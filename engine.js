/* Zhodler run-rate engine.
 *
 * ONE projection engine, shared by the dashboard (index.html) and the Scenario
 * Lab (lab.html), so a figure can never be computed two ways. No network, no
 * DOM, no hidden randomness: the same inputs always give the same answer (the optional "many possible futures" runs use a seeded
 * generator, so the same seed gives the same answer too).
 *
 * What it does: starts from what is owned and owed today and moves it forward
 * month by month using only
 *   - loan schedules (payment, balance, months left),
 *   - the money added each month,
 *   - today's rates (yield on stablecoin positions, the Aave borrow rate),
 *   - one stated path for the BTC price (flat by default).
 * The BTC price is the one thing nobody can know, so it is drawn three times:
 * the stated path, and a bad and a good case (the 1-in-10 outcomes on either
 * side, sized from how much BTC has really moved since Aug 2023).
 *
 * Everything is in USD (the database's unit); the pages convert for display.
 *
 * Version 3 adds the following. Every part is opt-in: with none of the new
 * inputs given, every function returns exactly what version 2 returned.
 *   - A target that depends on when work stops (targetReal / targetToday /
 *     targetAtRate): until the state pension starts the pot pays all the
 *     spending; after that only the part the pension does not cover. The
 *     target is (spending - pension) / withdrawal rate, plus one year of
 *     pension for each year to wait for it, in today's money, and it never
 *     exceeds spending / withdrawal rate. project, solveSaving and
 *     solveBtcGrowth all use this one target.
 *   - An optional tax layer (a.tax in simulate, plan.tax in the target; one
 *     object built by taxFrom). Off, every rate counts as 0 and nothing changes.
 *   - A home-sale event ({type:'houseSale'}), a cap on high yields
 *     (a.yieldGuard) and a loan-rate path (a.borrowSteps).
 *   - One definition of the pots (worth), a home-loan flag on scheduled loans
 *     (isHome), a net-worth-without-the-home series, targetShares on the
 *     projection, planFrom with euro inputs, and two small reference helpers
 *     (pensionEstimate, SWR_REFS).
 * Euro inputs are converted to dollars once, in planFrom, at the exchange rate
 * of the day; the rate is held fixed, so every euro result is exactly the
 * dollar result divided by that rate.
 *
 * Version 3 also reads ONE saved list of "what is in yield positions and what it
 * earns" (the database function yield_positions_latest, written by the Simulator's
 * server): buildState({ yieldList }). When the list is present and usable, every
 * crypto holding except BTC comes from it (earning and idle rows become the pools,
 * "other" rows become the flat pot line otherCrypto); when it is absent, null,
 * malformed or not from the server, buildState does exactly what it did before
 * and marks the state yieldSource 'typed' so pages can say "Typed, not live".
 * inputsFrom / startingLine / houseEvent are the one place where the pages' reads
 * become engine inputs, so the dashboard and the Lab cannot drift apart.
 */
(function (root) {
'use strict';
const E = {};
E.VERSION = 3;

// ── Measured constants (each says where it comes from) ──────────────────────
// Annualised size of BTC's daily moves, Binance BTC/USDT daily closes,
// 21 Aug 2023 - 18 Nov 2026 (measured 2026-11-18: 0.461; last 365 days 0.442).
E.BTC_VOL = 0.46;
E.BTC_VOL_SOURCE = 'BTC daily price moves, Aug 2023 to Nov 2026';
// 1.2816 standard deviations = the 10th / 90th percentile ("1 in 10").
E.Z_BAND = 1.2816;
// Aave v3 Arbitrum WBTC: extra collateral a liquidator takes on top of the debt repaid.
E.AAVE_LIQ_PENALTY = 0.07;
E.AAVE_LIQ_THRESHOLD_DEFAULT = 0.82;   // used only if the live read is unavailable. Aave WBTC: liquidation threshold 82% (the loan is closed by force when debt reaches 82% of the BTC's value); the 78% seen in Aave's account data is the borrowing LIMIT, not this
// Portuguese house prices: INE index (base 2015 = 100) stood at 280.21 in Q4 2025,
// i.e. +10.9% a year over ten years. Used ONLY in "past growth continues" mode.
E.HOUSE_PAST_GROWTH = 0.109;
E.HOUSE_PAST_SOURCE = 'INE house price index, 2015 to 2025: +10.9% a year';
// Wear on vehicles a few years old (the dashboard's depreciation curve runs
// 6-15% a year for the ages of the vehicles held).
E.VEHICLE_DEPRECIATION = 0.10;
// Cap on high stablecoin yields (used only when a.yieldGuard is set): a pool whose plain
// yearly rate is above `threshold` keeps it for `months` months, then earns at most `then`.
// 12 months because Pendle terms and reward programmes usually run under a year.
E.YIELD_GUARD = { threshold: 0.12, months: 12, then: 0.08 };
E.YIELD_GUARD_NOTE = 'Above 12%: falls to 8% after 12 months (advertised rates shrink once real money comes in, and terms and reward programmes usually run under a year).';
// Withdrawal rates that held up in research, for comparison (Morningstar, Arnott, 15 Sep 2026,
// data as of 30 Sep 2025; 90% success on a 40/60 portfolio).
E.SWR_REFS = [
    { pct: 3.9, years: 30, source: 'Morningstar, "What Is a Safe Withdrawal Rate for Early Retirement?", 15 Sep 2026: 3.9% lasted 30 years in 9 of 10 cases' },
    { pct: 3.3, years: 40, source: 'Morningstar, "What Is a Safe Withdrawal Rate for Early Retirement?", 15 Sep 2026: 3.3% lasted 40 years in 9 of 10 cases' },
];
// Tax rates the Lab shows when the tax switch is on and a rate was not typed (decimals).
E.TAX_DEFAULTS = { yield: 0.28, btcGain: 0, pension: 0.12, houseGain: 0.20 };
E.BTC_SYMBOLS = ['BTC', 'WBTC', 'CBBTC', 'TBTC', 'BTCB', 'SBTC', 'LBTC', 'RENBTC', 'SOLVBTC', 'UBTC', 'HBTC', '21BTC', 'AWBTC'];

const num = v => (v === null || v === undefined || isNaN(Number(v))) ? 0 : Number(v);

// Annual rate implied by a balance, a fixed monthly payment and the months left.
E.impliedRate = function (balance, payment, months) {
    if (!(balance > 0) || !(payment > 0) || !(months > 0)) return 0;
    if (payment * months <= balance) return 0;          // no interest (or not enough to repay)
    let lo = 1e-9, hi = 1;                              // monthly rate bounds
    for (let i = 0; i < 100; i++) {
        const r = (lo + hi) / 2;
        const pv = payment * (1 - Math.pow(1 + r, -months)) / r;
        if (pv > balance) lo = r; else hi = r;
    }
    return (lo + hi) / 2 * 12;
};

// BTC price in month m on the stated path, shifted by z standard deviations.
E.btcPriceAt = function (state, a, m) {
    const t = m / 12;
    let shock = 1;
    if (a.btcShockPct) {
        const f = Math.min(1, m / (a.btcShockMonths || 12));
        shock = Math.pow(1 + a.btcShockPct / 100, f);   // reaches the shocked level over the shock period, then stays
    }
    const vol = (a.btcVol === undefined || a.btcVol === null) ? E.BTC_VOL : a.btcVol;
    return state.btcPrice * shock * Math.pow(1 + (a.btcGrowth || 0), t) * Math.exp((a.btcZ || 0) * vol * Math.sqrt(t));
};

// BTC price at which the Aave loan is liquidated today.
E.liquidationPrice = function (state) {
    const lt = state.aaveLT || E.AAVE_LIQ_THRESHOLD_DEFAULT;
    return (state.aaveDebt > 0 && state.btcQty > 0) ? state.aaveDebt / (lt * state.btcQty) : null;
};

// Chance that BTC touches a price `dropFrac` below today's (e.g. -0.20) at some
// point within `months`, given its usual swings and the stated yearly growth.
// Standard result for a random walk with drift (reflection principle).
E.touchOdds = function (dropFrac, months, vol, growth) {
    const b = Math.log(1 + dropFrac), t = months / 12, s = (vol === undefined || vol === null) ? E.BTC_VOL : vol;
    if (!(b < 0) || !(t > 0) || !(s > 0)) return b >= 0 ? 1 : 0;
    const mu = Math.log(1 + (growth || 0));
    const phi = x => { // standard normal cumulative distribution (Abramowitz-Stegun 7.1.26, error < 1.5e-7)
        const z = Math.abs(x) / Math.SQRT2, k = 1 / (1 + 0.3275911 * z);
        const erf = 1 - (((((1.061405429 * k - 1.453152027) * k) + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-z * z);
        return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
    };
    const sd = s * Math.sqrt(t);
    return Math.min(1, phi((b - mu * t) / sd) + Math.exp(2 * mu * b / (s * s)) * phi((b + mu * t) / sd));
};

/* simulate(state, a) -> month-by-month series (index 0 = today).
 *
 * state (USD): btcQty, btcPrice, aaveDebt, aaveLT, aaveLtv (optional: Aave's borrowing limit, read live; only the borrow event uses it), sleeves, otherCrypto (optional, held flat), fund, cash, house,
 *              vehicles, otherDebt, loans[{label, balance, payment, monthsLeft, rate?}]
 * a (assumptions, rates as decimals per year):
 *   btcGrowth, btcShockPct, btcShockMonths, btcZ, btcVol,
 *   btcPath (optional): a BTC price for each month-end, index 0 = today, used in place of btcPriceAt (the "many possible
 *       futures" runs). Without it nothing changes. btcBridgeU (optional, with btcPath): one random number in (0,1) per
 *       month; each month the engine works out the price b at which the Aave loan would be force-closed; if both month-ends
 *       are above b, the chance that the price dipped through b in between is exp(-2 ln(P0/b) ln(P1/b) / (vol^2/12)); when
 *       the month's number is below it, the forced close happens at b. With vol 0 that chance is 0.
 *   sleeveYield, borrowRate, fundReturn, houseGrowth, vehicleDep,
 *   newMoneyInvest, newMoneyLoan (USD per month), freedToInvest (default true),
 *   events[{month, type, ...}], horizonMonths,
 *   pools[{name, amount, rate, basis, newPct}]   optional. The stablecoin positions held as
 *       separate pools, each growing at its own rate (basis 'apr' = plain rate, added monthly;
 *       'apy' = the yearly result with compounding already in it). newPct = that pool's share
 *       of the money invested each month. When given, it replaces sleeveYield.
 *       A rate that ends: forMonths (the rate holds for that many months) and thenRate (the
 *       rate afterwards, same basis). Without forMonths the rate holds for the whole run.
 *       keepHigh: true exempts the pool from the yield guard.
 *   tax {enabled, yield, btcGain, pension, houseGain}   decimals; when enabled is not true every rate counts as 0.
 *       yield: share of each month's growth taken (pools, single rate, fund). btcGain: share of the gain
 *       on BTC sold (measured from TODAY's price, not the buy price). houseGain: see houseSale.
 *   yieldGuard (true), yieldKeepHigh (true)   see E.YIELD_GUARD. A pool above the threshold keeps its rate
 *       for at most `months` months, then earns at most `then`. A single sleeveYield above the threshold
 *       is capped the same way unless yieldKeepHigh is set. Output: guarded / keptHigh (names).
 *   borrowSteps [{from, rate}]   the Aave borrow rate in month m is the rate of the last step with from <= m
 *       (later in the list wins a tie); before any step it is borrowRate.
 * events:
 *   {type:'cash', amount}            one-off money in (+) or out (-) of the stablecoin positions
 *   {type:'sellBtcRepay', fraction}  sell just enough BTC to repay that share of the Aave loan (default all)
 *   {type:'sellBtc', pct, to}        sell pct% of the BTC held then; proceeds to 'loan' (rest to positions) or 'invest'
 *   {type:'sleevesRepay', amount}    repay Aave from the stablecoin positions (default: as much as possible)
 *   {type:'loanLump', target, amount, from, keep}   pay a lump sum off a loan, after that month's normal payment. target = 'aave' or the
 *       label of a loan in state.loans (a loan with a payment schedule; an unknown or finished one is ignored). pay = the smaller of
 *       amount, the balance and, when from is 'positions' (the default), what the positions hold then; from 'outside' (a bonus, savings)
 *       takes it from nowhere in the pot. Aave: the loan falls by pay (from the positions this is exactly sleevesRepay). Bank loan: the
 *       balance falls by pay; paid off, it follows the paid-off rule (its payment is freed from the next month). keep 'term' keeps the end
 *       date instead: the payment becomes payment x balance after / balance before (exact for any rate), and the difference is freed.
 *       Output: out.lumps[] = {month, label, paid, cap, payBefore, payAfter, debtAfter, ignored?} (only when the event is used). cap = null,
 *       'balance' (the amount asked was more than the loan) or 'positions' (more than the positions held); debtAfter = the Aave loan after
 *       the lump (Aave only); ignored = 'noLoan' (no such loan, or it is already finished).
 *   {type:'borrow', amount}          borrow more on the Aave loan and put it into the stablecoin positions (pot-neutral). Applies only when
 *       there is an Aave loan, BTC behind it and a borrowing limit (state.aaveLtv, read live; no default): the amount is capped at
 *       ltv x BTC x price - loan. Output: out.borrows[] = {month, asked, done, capped, room, debtAfter, liqPrice, ignored?}
 *       (liqPrice = loan / (threshold x BTC) after the borrow; ignored 'noLoan' or 'noLimit'). Only when the event is used.
 *   {type:'houseSale', month, price, costBasis, costsPct, reinvestPct}   sell the home (only the first such event
 *       counts). price = the sale price in today's money; it follows the home's own growth to that month.
 *       costsPct and reinvestPct are decimals. The loan flagged isHome is paid off from the sale (its payment is
 *       freed from the next month); costs and the rest of the loan come off the price. A share reinvestPct
 *       of what is left goes into the next home (the `house` value, outside the pot); the gain, less the part
 *       put into the next home, is taxed at tax.houseGain; the rest goes to the positions. costBasis missing
 *       or not above zero = no gain counted (out.houseSale.noCostBasis is set). Result: out.houseSale =
 *       {month, price, costs, loan, gain, tax, toNextHome, toPot, noCostBasis}.
 * Output also: netWorthExHome (net worth leaving out the home and its loan), guarded, keptHigh, houseSale.
 *   flows (optional, a.flows: true): where each month's change in the pot came from. out.flows holds ten arrays, each one longer than
 *       the horizon with index 0 = 0, each a signed effect on the pot in dollars: btcMove, yield, fund, aaveInterest, moneyIn, oneOff,
 *       loanLump, btcSale, homeSale, forcedClose. btcMove[m] = BTC held at the start of the month x (price now - price a month ago);
 *       every other bucket is the change in (BTC at this month's price + positions + other crypto + fund - Aave loan) across its own
 *       step of the month. They add up exactly: the ten buckets of month m sum to pot[m] - pot[m-1]. Without a.flows, out.flows does
 *       not exist and nothing else changes. E.flowTotals sums them over a range of months.
 */
E.simulate = function (state, a) {
    const H = Math.max(1, Math.round(a.horizonMonths || 480));
    const lt = state.aaveLT || E.AAVE_LIQ_THRESHOLD_DEFAULT;
    let qty = num(state.btcQty), debt = num(state.aaveDebt), sleeves = num(state.sleeves), fund = num(state.fund),
        cash = num(state.cash), house = num(state.house), veh = num(state.vehicles);
    const other = num(state.otherDebt);
    const oc = num(state.otherCrypto);                 // other crypto (ETH, reward tokens, small balances): inside the pot, held flat, never earns
    const loans = (state.loans || []).map(l => ({
        label: l.label, bal: num(l.balance), pay: num(l.payment), isHome: !!l.isHome,
        r: ((l.rate !== undefined && l.rate !== null) ? num(l.rate) : E.impliedRate(num(l.balance), num(l.payment), num(l.monthsLeft))) / 12,
    }));
    const sy = num(a.sleeveYield) / 12, br = num(a.borrowRate) / 12;
    // Tax: when not switched on, every rate is 0 and the maths below is skipped (nothing changes).
    const taxOn = !!(a.tax && a.tax.enabled);
    const tY = taxOn ? Math.max(0, num(a.tax.yield)) : 0, tBtc = taxOn ? Math.max(0, num(a.tax.btcGain)) : 0, tHouse = taxOn ? Math.max(0, num(a.tax.houseGain)) : 0;
    const afterTax = f => (tY > 0 && f > 1) ? 1 + (f - 1) * (1 - tY) : f;
    // Yield guard (only when a.yieldGuard is set). The tolerance keeps a rate typed as exactly 12% under the line.
    const G = E.YIELD_GUARD, guardOn = !!a.yieldGuard, guarded = [], keptHigh = [], overLine = apr => apr > G.threshold + 1e-9;
    let syLate = sy;                                   // the single rate after the guard's months
    if (guardOn && !Array.isArray(a.pools) && overLine(num(a.sleeveYield))) {
        if (a.yieldKeepHigh) keptHigh.push('sleeveYield');
        else { guarded.push('sleeveYield'); syLate = Math.min(num(a.sleeveYield), G.then) / 12; }
    }
    // Aave borrow rate by month: the last step with from <= m (later in the list wins a tie).
    const steps = (Array.isArray(a.borrowSteps) ? a.borrowSteps : []).map((s, i) => ({ from: num(s.from), rate: num(s.rate), i }))
        .sort((x, y) => (x.from - y.from) || (x.i - y.i));
    const brAt = m => { let r = br; for (let i = 0; i < steps.length && steps[i].from <= m; i++) r = steps[i].rate / 12; return r; };
    // Pools are fitted to what is really held: amounts above it are scaled down
    // (money is never invented) and whatever is left over sits in a last pool
    // earning nothing. The same goes for shares of new money above / below 100%.
    let pools = null;
    if (Array.isArray(a.pools)) {
        pools = a.pools.map(p => {
            let until = Math.round(num(p.forMonths)), ends = until >= 1, thenRate = p.thenRate;
            if (guardOn && overLine(E.poolApr(p))) {
                if (p.keepHigh) keptHigh.push(String(p.name || ''));
                else {                                 // keep the high rate for at most G.months, then at most G.then
                    guarded.push(String(p.name || ''));
                    const from = ends ? p.thenRate : p.rate;      // the rate that would follow today's end, or the high rate itself
                    until = ends ? Math.min(until, G.months) : G.months; ends = true;
                    if (E.poolApr({ rate: from, basis: p.basis }) > G.then) thenRate = p.basis === 'apy' ? Math.pow(1 + G.then / 12, 12) - 1 : G.then;
                    else thenRate = from;
                }
            }
            return { name: String(p.name || ''), idle: false, bal: Math.max(0, num(p.amount)), f: E.poolMonthlyFactor(p), share: Math.max(0, num(p.newPct)) / 100,
                     until: ends ? until : Infinity, f2: ends ? E.poolMonthlyFactor({ rate: thenRate, basis: p.basis }) : 1 };
        });
        const asked = pools.reduce((t, p) => t + p.bal, 0), shares = pools.reduce((t, p) => t + p.share, 0);
        if (asked > sleeves) pools.forEach(p => { p.bal *= sleeves / asked; });
        if (shares > 1) pools.forEach(p => { p.share /= shares; });
        pools.push({ name: '', idle: true, bal: Math.max(0, sleeves - asked), f: 1, share: Math.max(0, 1 - shares), until: Infinity, f2: 1 });
    }
    const poolSum = () => pools.reduce((t, p) => t + p.bal, 0);
    const fg = Math.pow(1 + num(a.fundReturn), 1 / 12), hg = Math.pow(1 + num(a.houseGrowth), 1 / 12), vd = Math.pow(1 - num(a.vehicleDep), 1 / 12);
    const events = a.events || [];
    const path = a.btcPath && a.btcPath.length ? a.btcPath : null;
    const priceAt = path ? (m => path[m]) : (m => E.btcPriceAt(state, a, m));
    const bridgeU = path && a.btcBridgeU ? a.btcBridgeU : null;
    const bridgeVol = (a.btcVol === undefined || a.btcVol === null) ? E.BTC_VOL : a.btcVol;
    let freed = 0;
    const FLOW_KEYS = ['btcMove', 'yield', 'fund', 'aaveInterest', 'moneyIn', 'oneOff', 'loanLump', 'btcSale', 'homeSale', 'forcedClose'];
    const FLOW_OF_EVENT = { cash: 'oneOff', sellBtcRepay: 'btcSale', sellBtc: 'btcSale', sleevesRepay: 'loanLump', loanLump: 'loanLump', houseSale: 'homeSale' };   // borrow is pot-neutral: it falls into 'oneOff' as 0
    const fl = a.flows ? {} : null;
    if (fl) FLOW_KEYS.forEach(k => { fl[k] = [0]; });
    let wPrev = 0;                                     // the pot, at this month's price, after the last step that was booked
    const potAt = px => qty * px + sleeves + oc + fund - debt;
    const mark = (k, px) => { const w = potAt(px); fl[k][fl[k].length - 1] += w - wPrev; wPrev = w; };
    const out = { pot: [], netWorth: [], netWorthExHome: [], btcValue: [], btcPrice: [], btcQty: [], sleeves: [], aaveDebt: [], tradfiDebt: [],
                  events: [], liqMonth: null, aaveClearMonth: debt > 0 ? null : 0, shortfall: 0, guarded, keptHigh, houseSale: null, otherCrypto: oc };
    const snap = m => {
        const p = priceAt(m), btcV = qty * p;
        const tl = loans.reduce((s, l) => s + l.bal, 0), hl = loans.reduce((s, l) => s + (l.isHome ? l.bal : 0), 0);
        const pot = btcV + sleeves + oc + fund - debt;
        out.btcPrice.push(p); out.btcQty.push(qty); out.btcValue.push(btcV); out.sleeves.push(sleeves);
        out.aaveDebt.push(debt); out.tradfiDebt.push(tl + other);
        out.pot.push(pot); out.netWorth.push(pot + cash + house + veh - tl - other);
        out.netWorthExHome.push(pot + cash + veh - (tl - hl) - other);      // the home and the loan on it both left out
    };
    // Money into (+) or out of (-) the positions. In: split by each pool's share
    // of new money. Out: taken from every pool in proportion to its size.
    const move = x => {
        if (!pools) { sleeves += x; return; }
        if (x >= 0) pools.forEach(p => { p.bal += x * p.share; });
        else {
            const have = poolSum(), k = have > 0 ? Math.min(1, -x / have) : 0;
            pools.forEach(p => { p.bal *= 1 - k; });
            if (-x > have) out.shortfall += -x - have;
        }
        sleeves = poolSum();
    };
    const cleared = m => { if (debt < 0.005) { debt = 0; if (out.aaveClearMonth === null) { out.aaveClearMonth = m; out.events.push({ month: m, type: 'aaveCleared' }); } } };
    snap(0);
    for (let m = 1; m <= H; m++) {
        const p = priceAt(m);
        if (fl) { FLOW_KEYS.forEach(k => fl[k].push(0)); fl.btcMove[m] = qty * (p - priceAt(m - 1)); wPrev = potAt(p); }
        const s0 = sleeves, f0 = fund, d0 = debt;
        // 1. rates and wear
        if (pools) { pools.forEach(p => { p.bal *= afterTax(m <= p.until ? p.f : p.f2); }); sleeves = poolSum(); } else sleeves *= afterTax(1 + (m > G.months ? syLate : sy));
        fund *= afterTax(fg); debt *= 1 + brAt(m); house *= hg; veh *= vd;
        if (fl) { fl.yield[m] = sleeves - s0; fl.fund[m] = fund - f0; fl.aaveInterest[m] = -(debt - d0); wPrev = potAt(p); }
        // 2. bank loans follow their schedule; a finished loan frees its payment
        let freedNow = 0;                              // payments that end THIS month are free from next month on
        loans.forEach(l => {
            if (l.bal <= 0) return;
            const interest = l.bal * l.r;
            l.bal -= Math.min(l.bal, Math.max(0, l.pay - interest));
            if (l.bal <= 0.005) {
                l.bal = 0;
                if (a.freedToInvest !== false) freedNow += l.pay;
                out.events.push({ month: m, type: 'loanPaid', label: l.label });
            }
        });
        // 3. new money: part repays the Aave loan (until it is gone), the rest is invested
        let invest = num(a.newMoneyInvest) + freed;
        freed += freedNow;
        const toLoan = num(a.newMoneyLoan);
        if (debt > 0 && toLoan > 0) { const pay = Math.min(debt, toLoan); debt -= pay; invest += toLoan - pay; }
        else invest += toLoan;
        move(invest);
        if (fl) mark('moneyIn', p);
        // 4. one-off events
        events.forEach(ev => {
            if (ev.month !== m) return;
            if (ev.type === 'cash') move(num(ev.amount));
            else if (ev.type === 'sellBtcRepay') {
                const q = Math.min(qty, debt * (ev.fraction === undefined ? 1 : num(ev.fraction)) / p);
                qty -= q; debt -= q * p;
                if (tBtc > 0) { const t = q * Math.max(0, p - num(state.btcPrice)) * tBtc; if (t > 0) move(-t); }   // tax on the gain, taken from the positions
            } else if (ev.type === 'sellBtc') {
                const q = Math.min(qty, qty * num(ev.pct) / 100);
                let cashIn = q * p; qty -= q;
                if (tBtc > 0) cashIn -= q * Math.max(0, p - num(state.btcPrice)) * tBtc;     // tax on the gain, taken from the sale cash
                if (ev.to === 'loan') { const pay = Math.min(debt, cashIn); debt -= pay; cashIn -= pay; }
                move(cashIn);
            } else if (ev.type === 'sleevesRepay') {
                const pay = Math.max(0, Math.min(debt, sleeves, ev.amount === undefined ? Infinity : num(ev.amount)));
                move(-pay); debt -= pay;
            } else if (ev.type === 'loanLump') {
                const want = Math.max(0, num(ev.amount)), fromPos = ev.from !== 'outside', room = fromPos ? sleeves : Infinity;
                const rec = { month: m, label: String(ev.target), paid: 0, cap: null, payBefore: null, payAfter: null, debtAfter: null };
                const capOf = (pay, bal) => want > pay + 1e-9 ? (pay >= bal - 1e-9 ? 'balance' : 'positions') : null;
                if (ev.target === 'aave') {
                    if (!(debt > 0)) rec.ignored = 'noLoan';
                    else { const pay = Math.max(0, Math.min(want, debt, room)); if (fromPos) move(-pay); debt -= pay; rec.paid = pay; rec.cap = capOf(pay, debt + pay); rec.debtAfter = debt; }
                } else {
                    const l = loans.find(x => x.label === ev.target && x.bal > 0);
                    if (!l) rec.ignored = 'noLoan';
                    else {
                        const pay = Math.max(0, Math.min(want, l.bal, room)), before = l.bal;
                        if (fromPos) move(-pay);
                        l.bal -= pay; rec.paid = pay; rec.cap = capOf(pay, before); rec.payBefore = l.pay;
                        if (l.bal <= 0.005) {
                            l.bal = 0; if (a.freedToInvest !== false) freed += l.pay;
                            out.events.push({ month: m, type: 'loanPaid', label: l.label });
                        } else if (ev.keep === 'term' && pay > 0) {
                            const np = l.pay * l.bal / before;
                            if (a.freedToInvest !== false) freed += l.pay - np;
                            l.pay = np;
                        }
                        rec.payAfter = l.pay;
                    }
                }
                (out.lumps = out.lumps || []).push(rec);
            } else if (ev.type === 'borrow') {
                const asked = Math.max(0, num(ev.amount)), ltv = num(state.aaveLtv);
                const rec = { month: m, asked, done: 0, capped: false, room: 0, debtAfter: debt, liqPrice: null };
                if (!(debt > 0) || !(qty > 0)) rec.ignored = 'noLoan';
                else if (!(ltv > 0)) rec.ignored = 'noLimit';
                else {
                    rec.room = Math.max(0, ltv * qty * p - debt);
                    const x = Math.min(asked, rec.room);
                    debt += x; move(x);
                    rec.done = x; rec.capped = asked > rec.room + 1e-9; rec.debtAfter = debt; rec.liqPrice = debt / (lt * qty);
                }
                (out.borrows = out.borrows || []).push(rec);
            } else if (ev.type === 'houseSale') {
                if (out.houseSale) return;                              // a home is sold once; a second sale event is ignored
                const Pm = num(ev.price) * Math.pow(hg, m), costs = Pm * Math.max(0, num(ev.costsPct));
                const hl = loans.find(l => l.isHome), L = hl ? hl.bal : 0;       // balance after this month's scheduled payment
                const noBasis = !(Number(ev.costBasis) > 0);             // blank (or not above zero): no gain is counted
                const gain = noBasis ? 0 : Math.max(0, Pm - Number(ev.costBasis) - costs);
                const N = Pm - costs - L;                                // money in hand
                const toNext = Math.max(0, N) * Math.min(1, Math.max(0, num(ev.reinvestPct)));
                const open = Pm - L;
                const tax = gain * (open > 0 ? Math.max(0, 1 - toNext / open) : 1) * tHouse;
                const toPot = N - toNext - tax;
                move(toPot);                                            // a negative amount comes out of the positions
                if (hl && hl.bal > 0) {
                    hl.bal = 0; if (a.freedToInvest !== false) freed += hl.pay;
                    out.events.push({ month: m, type: 'loanPaid', label: hl.label });
                }
                house = toNext;
                out.houseSale = { month: m, price: Pm, costs, loan: L, gain, tax, toNextHome: toNext, toPot, noCostBasis: noBasis };
            }
            if (fl) mark(FLOW_OF_EVENT[ev.type] || 'oneOff', p);
            out.events.push({ month: m, type: ev.type });
        });
        if (sleeves < 0) { out.shortfall += -sleeves; sleeves = 0; }   // a one-off bigger than the positions: the gap is reported, not hidden
        cleared(m);
        if (fl) mark('oneOff', p);                      // the clamp above and a loan cleared to the cent
        // 5. liquidation: the loan is too large for the BTC behind it. BTC is sold
        //    to repay it, plus the liquidator's penalty.
        let px = p, hit = debt > 0 && debt >= lt * qty * p;
        if (!hit && bridgeU && debt > 0 && qty > 0 && bridgeVol > 0) {        // a dip through the forced-close price inside the month
            const b = debt / (lt * qty), p0 = priceAt(m - 1);
            if (p0 > b && p > b && bridgeU[m] < Math.exp(-2 * Math.log(p0 / b) * Math.log(p / b) / (bridgeVol * bridgeVol / 12))) { hit = true; px = b; }
        }
        if (hit) {
            const q = Math.min(qty, debt * (1 + E.AAVE_LIQ_PENALTY) / px);
            debt = Math.max(0, debt - q * px / (1 + E.AAVE_LIQ_PENALTY));
            qty -= q;
            if (out.liqMonth === null) { out.liqMonth = m; out.events.push({ month: m, type: 'liquidated', price: px }); }
            if (qty <= 1e-9) debt = 0;          // nothing left behind the loan
            cleared(m);
        }
        if (fl) mark('forcedClose', p);
        snap(m);
    }
    if (fl) out.flows = fl;
    out.loans = loans.map(l => ({ label: l.label, rate: l.r * 12 }));
    out.pools = pools ? pools.map(p => ({ name: p.name, idle: p.idle, balance: p.bal })) : null;   // balances at the end
    return out;
};

// The flows (a.flows: true) added up over months from..to (1 = the first month), by bucket, plus total (what the pot changed by)
// and carry (yield + aaveInterest: what the positions earn minus what the Aave loan costs). null when the run has no flows.
E.flowTotals = function (out, from, to) {
    const f = out && out.flows;
    if (!f) return null;
    const lo = Math.max(1, Math.round(num(from))), hi = Math.min(out.pot.length - 1, Math.round(num(to)));
    const t = {}; let total = 0;
    Object.keys(f).forEach(k => { let s = 0; for (let m = lo; m <= hi; m++) s += f[k][m]; t[k] = s; total += s; });
    t.total = total; t.carry = t.yield + t.aaveInterest;
    return t;
};

/* The target, in today's money, for someone who stops work at month m.
 *
 * plan: { expense (USD a year), swr (% a year), fireNumber, pensionYearly (USD a year, gross),
 *         pensionStartAge, curAge, tax {enabled, pension} }
 * Until the state pension starts the pot pays all the spending; after that only what the pension
 * does not cover. With X = spending, w = withdrawal rate, G = the pension counted (net of its tax
 * when tax is on, and never more than X), B = years from the age at month m to the pension age:
 *     R(m) = min( X / w ,  (X - G) / w + G * B )
 * so a pension can never raise the target. Bridge money is assumed to just keep up with prices.
 * Without a pension, or when expense / swr are absent (old callers pass only fireNumber), the
 * answer is fireNumber, exactly as before. `swrPct` swaps in another withdrawal rate (returns
 * null if expense is unknown). */
E.targetReal = function (plan, m, swrPct) {
    const p = plan || {}, X = num(p.expense), fn = num(p.fireNumber), other = swrPct !== undefined;
    const w = (other ? num(swrPct) : num(p.swr)) / 100;
    if (!(X > 0 && w > 0)) return other ? null : fn;
    const taxPension = (p.tax && p.tax.enabled) ? Math.max(0, num(p.tax.pension)) : 0;
    const G = Math.min(num(p.pensionYearly) * (1 - taxPension), X);
    if (!(G > 0)) return (!other && fn > 0) ? fn : X / w;
    const S = num(p.curAge) + num(m) / 12, B = Math.max(0, (num(p.pensionStartAge) || 68) - S);
    return Math.min(X / w, (X - G) / w + G * B);
};
// "Your target if you stop at the planned age", in today's money; and the same at another withdrawal rate.
E.targetToday = function (plan) { return E.targetReal(plan, num(plan && plan.retMonth)); };
E.targetAtRate = function (plan, swrPct) { return E.targetReal(plan, num(plan && plan.retMonth), swrPct); };

/* project(state, a, plan) -> the stated path plus the bad and good BTC cases.
 * plan: { fireNumber (USD today), inflation (decimal/yr), retMonth }, plus optionally the pension
 * fields described at targetReal. The target in month m is targetReal(plan, m) x (1 + inflation)^(m/12). */
E.project = function (state, a, plan) {
    const run = z => E.simulate(state, Object.assign({}, a, { btcZ: z }));
    const mid = run(0), low = run(-E.Z_BAND), high = run(E.Z_BAND);
    const H = mid.pot.length - 1;
    const infl = num(plan && plan.inflation);
    const hasTarget = num(plan && plan.fireNumber) > 0 || (num(plan && plan.expense) > 0 && num(plan && plan.swr) > 0);
    const target = m => E.targetReal(plan, m) * Math.pow(1 + infl, m / 12);
    const firstAbove = (arr, fn) => { for (let m = 0; m <= H; m++) if (arr[m] >= fn(m)) return m; return null; };
    const retMonth = Math.min(H, Math.max(0, Math.round(num(plan && plan.retMonth))));
    const res = { mid, low, high, H, retMonth, target,
        fire: hasTarget ? { mid: firstAbove(mid.pot, target), low: firstAbove(low.pot, target), high: firstAbove(high.pot, target) } : null,
        atRet: { mid: mid.pot[retMonth], low: low.pot[retMonth], high: high.pot[retMonth], target: target(retMonth) },
    };
    // When each level is first reached (series: 'pot' or 'netWorth').
    res.milestones = (levels, series) => levels.map(lv => {
        const s = series || 'pot', flat = () => lv;
        return { level: lv, mid: firstAbove(mid[s], flat), low: firstAbove(low[s], flat), high: firstAbove(high[s], flat) };
    });
    // When the pot first reaches each share of the (rising) target, e.g. [0.25, 0.5, 1]. null = not reached
    // within the run. A share of 1 gives the same month as `fire`.
    res.targetShares = shares => shares.map(s => {
        const k = m => num(s) * target(m);
        return { share: s, mid: firstAbove(mid.pot, k), low: firstAbove(low.pot, k), high: firstAbove(high.pot, k) };
    });
    return res;
};

// Monthly new money needed for the stated path to reach the FIRE number by
// retirement. Returns the TOTAL per month (invest + loan), or null if even
// `cap` a month is not enough.
E.solveSaving = function (state, a, plan, cap) {
    const infl = num(plan.inflation), rm = Math.round(num(plan.retMonth)), real = E.targetReal(plan, rm);
    if (!(real > 0) || !(rm > 0)) return null;
    const goal = real * Math.pow(1 + infl, rm / 12);
    const horizon = Math.max(rm, 1);
    const end = extra => E.simulate(state, Object.assign({}, a, { btcZ: 0, horizonMonths: horizon, newMoneyInvest: num(a.newMoneyInvest) + extra })).pot[rm];
    if (end(0) >= goal) return num(a.newMoneyInvest) + num(a.newMoneyLoan);
    let lo = 0, hi = cap || 100000;
    if (end(hi) < goal) return null;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (end(mid) >= goal) hi = mid; else lo = mid; }
    return num(a.newMoneyInvest) + num(a.newMoneyLoan) + hi;
};

/* The one yield on ALL the dollar money (the stablecoin positions, idle dollars included, held for the whole projection) that makes
 * the stated path reach the FIRE number by retirement, everything else unchanged (new money, loans, events, tax; the yield guard
 * and the per-platform rates are set aside, and BTC stays on its stated path). The smallest y in [0, 0.60], by 60 halvings, for the
 * same goal as solveSaving. Returns { status, rate }:
 *   'solved'       rate = y (a decimal a year)
 *   'already'      rate 0: the goal is reached with no yield at all
 *   'unreachable'  rate null: even 60% a year is not enough
 *   'none'         rate null: a yield changes the pot by less than $1 (there is no dollar money for it to work on), or there is no goal */
E.solveYield = function (state, a, plan) {
    const infl = num(plan.inflation), rm = Math.round(num(plan.retMonth)), real = E.targetReal(plan, rm);
    if (!(real > 0) || !(rm > 0)) return { status: 'none', rate: null };
    const goal = real * Math.pow(1 + infl, rm / 12);
    const end = y => E.simulate(state, Object.assign({}, a, { btcZ: 0, pools: undefined, sleeveYield: y, yieldGuard: false, horizonMonths: rm })).pot[rm];
    const at0 = end(0), top = end(0.6);
    if (top - at0 < 1) return { status: 'none', rate: null };
    if (at0 >= goal) return { status: 'already', rate: 0 };
    if (top < goal) return { status: 'unreachable', rate: null };
    let lo = 0, hi = 0.6;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (end(mid) >= goal) hi = mid; else lo = mid; }
    return { status: 'solved', rate: hi };
};

// BTC growth per year needed for the stated path to reach the FIRE number by
// retirement, everything else unchanged. Returns a decimal, or null if out of range.
E.solveBtcGrowth = function (state, a, plan) {
    const infl = num(plan.inflation), rm = Math.round(num(plan.retMonth)), real = E.targetReal(plan, rm);
    if (!(real > 0) || !(rm > 0) || !(state.btcQty > 0)) return null;
    const goal = real * Math.pow(1 + infl, rm / 12);
    const end = g => E.simulate(state, Object.assign({}, a, { btcZ: 0, horizonMonths: rm, btcGrowth: g, btcShockPct: 0 })).pot[rm];
    let lo = -0.5, hi = 5;
    if (end(hi) < goal) return null;
    if (end(lo) >= goal) return lo;
    for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (end(mid) >= goal) hi = mid; else lo = mid; }
    return hi;
};

/* Many possible futures (the Scenario Lab's small Monte Carlo).
 * The same plan is replayed with made-up BTC price histories: simple lognormal monthly steps,
 *   log return of month m = ln(1 + g) / 12 + vol * sqrt(1 / 12) * z,   z from a seeded generator (mulberry32 + Box-Muller),
 * so the middle of the runs follows the Lab's middle line and the 10th / 90th percentile prices follow btcPriceAt at +-Z_BAND
 * (the band lines). A run's random numbers depend only on (seed, run number), never on how the runs are split into chunks,
 * so the same seed and inputs always give the same answer. The scenario and the comparison line ("If nothing changes" or
 * "Past growth continues") are replayed on the SAME prices. Everything else in simulate runs unchanged.
 * Dips inside a month are handled by the bridge correction in simulate (btcBridgeU). */
E.MC_RUNS = 1000;
E.mulberry32 = function (seed) {
    let s = seed >>> 0;
    return function () {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
};
const mix32 = x => { x = Math.imul(x ^ (x >>> 16), 0x85EBCA6B); x = Math.imul(x ^ (x >>> 13), 0xC2B2AE35); return (x ^ (x >>> 16)) >>> 0; };
// The random numbers of one run: z[1..H] standard normal (Box-Muller), u[1..H] uniform in (0,1) for the within-month dips.
E.mcDraws = function (seed, run, H) {
    const rnd = E.mulberry32(mix32((mix32(seed >>> 0) + Math.imul(run + 1, 0x9E3779B1)) >>> 0));
    const z = new Float64Array(H + 1), u = new Float64Array(H + 1);
    for (let m = 1; m <= H; m++) z[m] = Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
    for (let m = 1; m <= H; m++) u[m] = rnd();
    return { z, u };
};
// The middle BTC price for each month-end (growth and any shock of the stated path, no luck).
E.mcMean = function (state, a, H) {
    const a0 = Object.assign({}, a, { btcZ: 0 }), out = new Float64Array(H + 1);
    for (let m = 0; m <= H; m++) out[m] = E.btcPriceAt(state, a0, m);
    return out;
};
// One made-up BTC price history: the middle price times exp(vol * sqrt(1/12) * running sum of z).
E.mcPath = function (mean, z, vol) {
    const H = mean.length - 1, v = (vol === undefined || vol === null) ? E.BTC_VOL : vol, k = v * Math.sqrt(1 / 12), path = new Float64Array(H + 1);
    path[0] = mean[0];
    let cum = 0;
    for (let m = 1; m <= H; m++) { cum += k * z[m]; path[m] = mean[m] * Math.exp(cum); }
    return path;
};
// One case (starting line or scenario) on one made-up history. bridge false = month-end prices only (used to show the dips matter).
E.mcCase = function (state, a, mean, draws, bridge) {
    const path = E.mcPath(mean, draws.z, a.btcVol);
    return E.simulate(state, Object.assign({}, a, { btcPath: path, btcBridgeU: bridge === false ? null : draws.u }));
};
E.mcTarget = function (plan) { const infl = num(plan && plan.inflation); return m => E.targetReal(plan, m) * Math.pow(1 + infl, m / 12); };
// Runs from..from+count-1 of this seed. a / plan = the case shown; baseA / basePlan = the comparison line (omit, or pass the same
// object, when the case IS the comparison line). Returns plain typed arrays (cheap to send from a worker).
E.mcChunk = function (state, a, plan, baseA, basePlan, seed, from, count, opts) {
    const bridge = !(opts && opts.bridge === false);
    const H = Math.max(1, Math.round(a.horizonMonths || 480));
    const hasTarget = num(plan && plan.fireNumber) > 0 || (num(plan && plan.expense) > 0 && num(plan && plan.swr) > 0);
    const retMonth = Math.min(H, Math.max(0, Math.round(num(plan && plan.retMonth)))), target = E.mcTarget(plan);
    const tgt = new Float64Array(retMonth + 1);
    if (hasTarget) for (let m = 0; m <= retMonth; m++) tgt[m] = target(m);
    const mean = E.mcMean(state, a, H);
    const same = !baseA || baseA === a;
    const baseMean = same ? null : E.mcMean(state, baseA, H);
    const baseRet = same ? retMonth : Math.min(H, Math.max(0, Math.round(num(basePlan && basePlan.retMonth))));
    const res = { from, count, H, retMonth, hasTarget, hasBase: !same, pots: new Float64Array(count * (H + 1)), liq: new Int16Array(count),
                  reached: new Uint8Array(count), retPot: new Float64Array(count), ahead: new Uint8Array(count) };
    for (let i = 0; i < count; i++) {
        const draws = E.mcDraws(seed, from + i, H), o = E.mcCase(state, a, mean, draws, bridge);
        res.pots.set(o.pot, i * (H + 1));
        res.liq[i] = o.liqMonth === null ? 0 : o.liqMonth;
        res.retPot[i] = o.pot[retMonth];
        if (hasTarget) { let ok = 0; for (let m = 0; m <= retMonth; m++) if (o.pot[m] >= tgt[m]) { ok = 1; break; } res.reached[i] = ok; }
        if (!same) { const bo = E.mcCase(state, baseA, baseMean, draws, bridge); res.ahead[i] = o.pot[retMonth] > bo.pot[baseRet] + 0.005 ? 1 : 0; }
    }
    return res;
};
// Percentile of an ascending array (linear between neighbours).
E.percentile = function (sorted, p) {
    const n = sorted.length; if (!n) return NaN;
    const x = p * (n - 1), i = Math.floor(x), f = x - i;
    return i + 1 < n ? sorted[i] * (1 - f) + sorted[i + 1] * f : sorted[n - 1];
};
// Put the chunks together: shares (with their give-or-take, 95%), the pot at the stop age, and the fan
// (10th / 25th / 50th / 75th / 90th percentile of the pot for each month).
E.mcSummarise = function (parts) {
    const ps = parts.slice().sort((x, y) => x.from - y.from), P0 = ps[0], H = P0.H, W = H + 1;
    const n = ps.reduce((t, c) => t + c.count, 0), sum = f => ps.reduce((t, c) => { for (let i = 0; i < c.count; i++) t += f(c, i); return t; }, 0);
    const share = f => sum(f) / n, moe = p => 1.96 * Math.sqrt(Math.max(p * (1 - p), 0) / n);
    const retPots = new Float64Array(n);
    { let k = 0; ps.forEach(c => { for (let i = 0; i < c.count; i++) retPots[k++] = c.retPot[i]; }); }
    retPots.sort();
    const out = { n, H, retMonth: P0.retMonth, hasTarget: P0.hasTarget, hasBase: P0.hasBase };
    out.reached = P0.hasTarget ? share((c, i) => c.reached[i]) : null;
    out.liq = share((c, i) => c.liq[i] > 0 ? 1 : 0);
    out.liq12 = share((c, i) => c.liq[i] > 0 && c.liq[i] <= 12 ? 1 : 0);
    out.ahead = P0.hasBase ? share((c, i) => c.ahead[i]) : null;
    out.moe = { reached: out.reached === null ? null : moe(out.reached), liq: moe(out.liq), liq12: moe(out.liq12), ahead: out.ahead === null ? null : moe(out.ahead) };
    out.pot = { low: E.percentile(retPots, 0.1), mid: E.percentile(retPots, 0.5), high: E.percentile(retPots, 0.9) };
    const fan = { p10: new Float64Array(W), p25: new Float64Array(W), p50: new Float64Array(W), p75: new Float64Array(W), p90: new Float64Array(W) }, col = new Float64Array(n);
    for (let m = 0; m < W; m++) {
        let k = 0;
        ps.forEach(c => { for (let i = 0; i < c.count; i++) col[k++] = c.pots[i * W + m]; });
        col.sort();
        fan.p10[m] = E.percentile(col, 0.1); fan.p25[m] = E.percentile(col, 0.25); fan.p50[m] = E.percentile(col, 0.5); fan.p75[m] = E.percentile(col, 0.75); fan.p90[m] = E.percentile(col, 0.9);
    }
    out.fan = fan;
    return out;
};

/* The saved list of yield positions (Plan 1, docs/YIELD_SOURCE_AND_MERGE_PLANS_2026-11-28.md).
 * list = { id, read_at, origin, fx, totals, positions[{id, group, platform, chain, token, label, amount_usd,
 *          rate_apr_pct, rate_basis_original, rate_source, rate_source_detail, rate_read_at, typed_rate_apr_pct,
 *          typed_rate_date, live_rate_apr_pct, use_typed, above_guard}] }, group one of earning, idle, other, btc, debt.
 * Rates are plain yearly rates (APR) in percent. yieldListCheck says whether the list may be used:
 *   none        no list was saved yet (null / absent)
 *   origin      origin is not 'server' (a test row)
 *   malformed   anything that does not add up: not an object, a row that is not an object, a missing or repeated id,
 *               an unknown group, an amount that is not a number or below 0, a rate that is not a number, a read time that
 *               is not a date, totals that are missing or do not equal the re-added rows (earning, idle, other, to 5 cents)
 * A list older than E.YIELD_LIST_STALE_HOURS is still used (stale: true): the page says how old it is. */
E.YIELD_LIST_STALE_HOURS = 24;
E.YIELD_GROUPS = ['earning', 'idle', 'other', 'btc', 'debt'];
E.yieldListCheck = function (list, now) {
    const no = (reason, why) => ({ usable: false, reason, why, rows: [], readAt: null, ageHours: null, stale: false });
    if (list === null || list === undefined) return no('none', 'no saved list of positions yet');
    if (typeof list !== 'object' || Array.isArray(list)) return no('malformed', 'the saved list is not an object');
    if (list.origin !== 'server') return no('origin', 'the saved list is not from the server (origin ' + JSON.stringify(list.origin === undefined ? null : list.origin) + ')');
    const bad = why => no('malformed', why), fin = v => typeof v === 'number' && isFinite(v);
    if (!Array.isArray(list.positions)) return bad('the saved list has no positions');
    if (!list.totals || typeof list.totals !== 'object' || Array.isArray(list.totals)) return bad('the saved list has no totals');
    const at = Date.parse(list.read_at);
    if (!isFinite(at)) return bad('the saved list has no read time');
    const rows = [], seen = {};
    for (let i = 0; i < list.positions.length; i++) {
        const p = list.positions[i];
        if (!p || typeof p !== 'object' || Array.isArray(p)) return bad('row ' + (i + 1) + ' is not an object');
        const id = typeof p.id === 'string' ? p.id.trim() : '';
        if (!id) return bad('row ' + (i + 1) + ' has no id');
        if (seen[id.toLowerCase()]) return bad('the id ' + id + ' appears twice');
        seen[id.toLowerCase()] = true;
        if (!E.YIELD_GROUPS.includes(p.group)) return bad('row ' + id + ' has an unknown group');
        if (!fin(p.amount_usd) || p.amount_usd < 0) return bad('row ' + id + ' has a bad amount');
        if (p.rate_apr_pct !== null && p.rate_apr_pct !== undefined && !fin(p.rate_apr_pct)) return bad('row ' + id + ' has a bad rate');
        rows.push({ id, group: p.group, platform: String(p.platform || ''), chain: String(p.chain || ''), token: String(p.token || ''), label: String(p.label || p.token || id),
                    amount: p.amount_usd, aprPct: p.group === 'earning' ? num(p.rate_apr_pct) : (p.group === 'idle' ? 0 : null),
                    source: p.rate_source || 'none', detail: String(p.rate_source_detail || ''), rateReadAt: p.rate_read_at || null,
                    typedAprPct: fin(p.typed_rate_apr_pct) ? p.typed_rate_apr_pct : null, typedDate: p.typed_rate_date || null,
                    liveAprPct: fin(p.live_rate_apr_pct) ? p.live_rate_apr_pct : null, useTyped: p.use_typed === true,
                    aboveGuard: p.above_guard === true, basisOriginal: p.rate_basis_original || null });
    }
    const sum = g => rows.reduce((t, r) => t + (r.group === g ? r.amount : 0), 0), T = list.totals;
    for (const [k, g] of [['earning_usd', 'earning'], ['idle_usd', 'idle'], ['other_usd', 'other']]) {
        if (!fin(T[k])) return bad('the totals have no ' + k);
        if (Math.abs(sum(g) - T[k]) > 0.05) return bad('the totals do not match the rows (' + k + ')');
    }
    const nowMs = now === undefined || now === null ? Date.now() : new Date(now).getTime();
    const ageHours = Math.max(0, (nowMs - at) / 3600000);
    return { usable: true, reason: null, why: null, rows, readAt: new Date(at).toISOString(), ageHours, stale: ageHours > E.YIELD_LIST_STALE_HOURS,
             id: list.id === undefined ? null : list.id, fx: fin(list.fx) ? list.fx : null, totals: T };
};
// A readable name for a pool made from a list row ("Aave v3 USDC supply"; a bare token gets its platform and chain).
E.yieldRowName = function (r) {
    const l = String(r.label || r.token || r.id), p = String(r.platform || '');
    return (!p || l.toLowerCase().includes(p.toLowerCase())) ? l : (p + ' ' + l + (r.chain ? ' · ' + r.chain : ''));
};

/* buildState(src) — turn the dashboard's own data into the engine's starting point.
 * src: { bootstrap (dashboard_bootstrap), manualAssets (manual_assets_list),
 *        loanDetails (loan_details_list), eurUsd, aave (live read or null),
 *        yieldList (yield_positions_latest, optional: see yieldListCheck) }
 * BTC and the Aave loan always come from the bootstrap (BTC as a quantity so its price can move; the loan from
 * the DeFi borrow rows, with the live read for its liquidation threshold and rate): the list holds only dollar
 * amounts for BTC and its borrows, and the projection needs the quantity. With a usable list every other crypto
 * holding comes from the list instead (sleeves = earning + idle, otherCrypto = other) and is NOT also taken
 * from the bootstrap, so nothing is counted twice. Without one, every non-BTC crypto holding is a stablecoin
 * position, as before, and yieldSource is 'typed'.
 * yieldInfo: { source 'list'|'typed', reason, why, readAt, ageHours, stale, ... } for the pages to show. */
E.buildState = function (src) {
    const b = src.bootstrap || {}, hs = Array.isArray(b.holdings) ? b.holdings : [];
    const fx = num(src.eurUsd) || 1, aave = src.aave || null;
    const isBtc = h => E.BTC_SYMBOLS.includes(String(h.asset || '').toUpperCase());
    const yl = E.yieldListCheck(src.yieldList, src.now), useList = yl.usable;
    let bootNonBtc = 0;                                // the non-BTC crypto the dashboard's own rows hold (the old rule's figure), kept to compare with a saved list
    const st = { btcQty: 0, btcPrice: num((b.btc || {}).price_usd), aaveDebt: 0, aaveLT: E.AAVE_LIQ_THRESHOLD_DEFAULT,
                 sleeves: 0, otherCrypto: 0, fund: 0, cash: 0, house: 0, vehicles: 0, otherDebt: 0, loans: [], sleeveParts: [],
                 yieldRows: null, yieldSource: 'typed' };
    st.btcQty = num((b.btc || {}).holdings);
    hs.forEach(h => {
        const v = num(h.usd_value), manual = h.protocol === 'manual';
        if (h.position_type === 'borrow') {
            if (!manual && ['defi_wallet', 'cex'].includes(h.account_type)) st.aaveDebt += Math.abs(v);
            return;                                    // manual loans are handled below from manualAssets
        }
        if (!manual && h.scope_class === 'crypto') {
            if (isBtc(h)) return;                      // BTC is carried as quantity x price
            if (v > 0) bootNonBtc += v;
            if (v > 0 && !useList) { st.sleeves += v; st.sleeveParts.push({ protocol: h.protocol || 'wallet', asset: h.asset, value: v }); }
            return;                                    // with a list, every non-BTC crypto holding comes from the list below
        }
        if (manual) {
            if (h.account_type === 'real_estate') st.house += v;
            else if (['motorbike', 'vehicle'].includes(h.account_type)) st.vehicles += v;
            else if (h.account_type === 'bank') st.cash += v;
            else st.fund += v;                         // manual investments (fund, portfolio)
        } else if (v > 0) st.fund += v;                // priced portfolios outside the crypto scope
    });
    if (useList) {
        st.yieldRows = yl.rows; st.yieldSource = 'list';
        yl.rows.forEach(r => {
            if (r.group === 'earning' || r.group === 'idle') { st.sleeves += r.amount; st.sleeveParts.push({ protocol: r.platform, asset: r.token, value: r.amount }); }
            else if (r.group === 'other') st.otherCrypto += r.amount;
        });
    }
    st.yieldInfo = { source: st.yieldSource, reason: yl.reason, why: yl.why, readAt: yl.readAt, ageHours: yl.ageHours, stale: yl.stale, id: yl.id === undefined ? null : yl.id,
                     listBtcUsd: useList ? yl.rows.reduce((t, r) => t + (r.group === 'btc' ? r.amount : 0), 0) : null };
    // With a usable list: how the Simulator's live reading (the list) differs from the dashboard's own stored figures, for the note under the positions.
    //   gap     = (list non-BTC + list BTC - list debt) - (stored non-BTC + stored BTC - stored Aave loan)     (+ = the list is higher)
    //   labPart = list non-BTC - stored non-BTC: the part the Lab itself uses (BTC and the Aave loan stay the dashboard's figures)
    if (useList) {
        const sumG = g => yl.rows.reduce((t, r) => t + (r.group === g ? r.amount : 0), 0);
        const listNonBtc = sumG('earning') + sumG('idle') + sumG('other'), listBtc = sumG('btc'), listDebt = sumG('debt'), bootBtc = st.btcQty * st.btcPrice;
        st.yieldInfo.zhodler = { listNonBtc, listBtc, listDebt, bootNonBtc, bootBtc, bootDebt: st.aaveDebt, gap: (listNonBtc + listBtc - listDebt) - (bootNonBtc + bootBtc - st.aaveDebt), labPart: listNonBtc - bootNonBtc };
    }
    if (aave && aave.liqThreshold > 0) st.aaveLT = aave.liqThreshold;
    if (aave && aave.ltv > 0) st.aaveLtv = aave.ltv;     // Aave's borrowing limit (a share of the BTC value), live only: there is no default
    // Bank loans: balance from manual_assets_list (native currency), schedule from loan_details_list.
    const details = {};
    (src.loanDetails || []).forEach(d => { details[String(d.label).toLowerCase()] = d; });
    (src.manualAssets || []).filter(x => x.kind === 'loan').forEach(x => {
        const eur = x.currency === 'EUR', k = eur ? fx : 1;
        const balNative = (eur && x.original_value !== null && x.original_value !== undefined) ? Math.abs(num(x.original_value)) : Math.abs(num(x.value));
        const balUsd = eur ? balNative * fx : Math.abs(num(x.value));
        const d = details[String(x.label).toLowerCase()];
        const pay = d ? num(d.monthly_payment) : 0;
        let left = d ? num(d.remaining_months) : 0;
        if (d && left > 0 && d.updated_at) {           // months typed once and never counted down: take off the months since
            const u = new Date(d.updated_at), now = src.now ? new Date(src.now) : new Date();
            if (!isNaN(u.getTime())) left -= Math.max(0, (now.getFullYear() - u.getFullYear()) * 12 + (now.getMonth() - u.getMonth()));
        }
        if (pay > 0 && left > 0) {
            const rate = (d.interest_rate_pct !== null && d.interest_rate_pct !== undefined) ? num(d.interest_rate_pct) / 100 : E.impliedRate(balNative, pay, left);
            st.loans.push({ label: x.label, balance: balUsd, payment: pay * k, monthsLeft: left, rate,
                            rateSource: (d.interest_rate_pct !== null && d.interest_rate_pct !== undefined) ? 'typed' : 'implied' });
        } else st.otherDebt += balUsd;                 // no schedule on record: held flat
    });
    // Which scheduled loan is the home loan: the one named in src.homeLoanLabel; if none is named (or the
    // name matches nothing), the first whose label looks like a mortgage; otherwise none. The saved label
    // '__none__' means "no home loan": nothing is flagged and nothing is guessed.
    const saved = String(src.homeLoanLabel || '').trim().toLowerCase();
    let home = null;
    if (saved !== '__none__') {
        home = saved ? st.loans.find(l => String(l.label).trim().toLowerCase() === saved) : null;
        if (!home) home = st.loans.find(l => /house|home|casa|habita|mortgage|hipotec/i.test(String(l.label)));
    }
    st.loans.forEach(l => { l.isHome = l === home; });
    return st;
};

/* worth(state) -> the three pots, on ONE definition (the dashboard and the Lab both read this).
 *   pot            = BTC + stablecoin positions + other crypto + fund - Aave loan (what the target is measured against)
 *   netWorth       = pot + bank + home + vehicles - all bank loans - loans with no schedule
 *   netWorthExHome = net worth - home + the loan flagged isHome
 * home / homeLoan are the two figures taken out. */
E.worth = function (state) {
    const s = state || {}, loans = s.loans || [];
    const pot = num(s.btcQty) * num(s.btcPrice) + num(s.sleeves) + num(s.otherCrypto) + num(s.fund) - num(s.aaveDebt);
    const tl = loans.reduce((t, l) => t + num(l.balance), 0), hl = loans.reduce((t, l) => t + (l.isHome ? num(l.balance) : 0), 0);
    const netWorth = pot + num(s.cash) + num(s.house) + num(s.vehicles) - tl - num(s.otherDebt);
    return { pot, netWorth, netWorthExHome: pot + num(s.cash) + num(s.vehicles) - (tl - hl) - num(s.otherDebt), home: num(s.house), homeLoan: hl, otherCrypto: num(s.otherCrypto) };
};

// One name per platform, so a typed "Morpho Clearstar" meets the position "Morpho".
E.platformFamily = function (n) {
    const s = String(n || '').toLowerCase();
    return s.includes('pendle') ? 'pendle' : s.includes('morpho') ? 'morpho' : s.includes('aave') ? 'aave' : s.includes('hyperliquid') ? 'hyperliquid' : s;
};

// A pool's rate as a monthly growth factor, and as a plain yearly rate (APR).
E.poolMonthlyFactor = function (p) {
    const r = Math.max(-0.99, num(p && p.rate));
    return (p && p.basis === 'apy') ? Math.pow(1 + r, 1 / 12) : 1 + r / 12;
};
E.poolApr = function (p) { return (E.poolMonthlyFactor(p) - 1) * 12; };

// Whether to say that the saved list differs from the dashboard's own figures (yieldInfo.zhodler), and how loudly: shown from the larger of $100 and
// 0.5% of the pot; "large" (violet, check every position appears on both) from 5% of the pot. null when there is no list.
E.gapNote = function (z, pot) {
    if (!z) return null;
    const g = Math.abs(num(z.gap)), p = Math.abs(num(pot));
    return { show: g >= Math.max(100, 0.005 * p), warn: g >= 0.05 * p, gap: num(z.gap), labPart: num(z.labPart), otherPart: num(z.gap) - num(z.labPart) };
};

// Today's positions as pools. Without a saved list: one per platform, at the rate typed for it; balances under
// $100 or 1% of the total are gathered into one line. With one: ONE POOL PER LIST ROW (earning and idle, in the list's
// order), at the row's own rate; the row's id, tag (live / measured / typed / none / idle) and ages ride along for display.
// New money is shared out in the same proportions (whole percentages adding to 100).
E.defaultPools = function (state, loanSim) {
    const pools = [];
    if (state && Array.isArray(state.yieldRows)) {
        state.yieldRows.forEach(r => {
            if (r.group !== 'earning' && r.group !== 'idle') return;
            pools.push({ name: E.yieldRowName(r), src: r.platform, id: r.id, amount: r.amount, rate: r.aprPct / 100, basis: 'apr',
                         group: r.group, tag: r.group === 'idle' ? 'idle' : r.source, rateReadAt: r.rateReadAt, typedDate: r.typedDate });
        });
    } else {
        const parts = E.sleeveYield(state, loanSim).parts, total = parts.reduce((t, p) => t + p.value, 0);
        const floor = Math.max(100, total * 0.01);
        let small = 0, smallW = 0;
        parts.forEach(p => {
            if (p.value >= floor) pools.push({ name: p.protocol === 'wallet' ? 'Wallet (idle)' : p.protocol, src: p.protocol, amount: p.value, rate: p.apr / 100, basis: 'apr' });
            else { small += p.value; smallW += p.value * p.apr; }
        });
        if (small >= 1) pools.push({ name: 'Wallet and small balances', amount: small, rate: smallW / small / 100, basis: 'apr' });
    }
    const sum = pools.reduce((t, p) => t + p.amount, 0);
    let left = 100;
    pools.forEach(p => { p.exact = sum > 0 ? p.amount / sum * 100 : 0; p.newPct = Math.floor(p.exact); left -= p.newPct; });
    pools.slice().sort((x, y) => (y.exact - y.newPct) - (x.exact - x.newPct)).forEach(p => { if (left > 0 && sum > 0) { p.newPct += 1; left -= 1; } });
    pools.forEach(p => { delete p.exact; });
    return pools;
};

// Yield on the stablecoin positions, weighted by where the money sits today.
// With a saved list: sum(amount x APR) / (earning + idle) over the list's rows (idle rows count at 0%).
// Without one: loanSim.platforms carries the rates the owner typed in Loan Payoff; a
// position whose platform has no typed rate counts as 0%. Entries that carry a position `id`
// (written per position by the Simulator) are never averaged into a platform's rate.
E.sleeveYield = function (state, loanSim) {
    if (state && Array.isArray(state.yieldRows)) {
        let total = 0, yearly = 0; const parts = [];
        state.yieldRows.forEach(r => {
            if (r.group !== 'earning' && r.group !== 'idle') return;
            total += r.amount; yearly += r.amount * num(r.aprPct) / 100;
            const row = parts.find(x => x.protocol === r.platform);
            if (row) { row.value += r.amount; row.w += r.amount * num(r.aprPct); } else parts.push({ protocol: r.platform, value: r.amount, w: r.amount * num(r.aprPct) });
        });
        parts.forEach(x => { x.apr = x.value > 0 ? x.w / x.value : 0; delete x.w; });
        return { rate: total > 0 ? yearly / total : 0, parts: parts.sort((x, y) => y.value - x.value) };
    }
    const plats = (loanSim && Array.isArray(loanSim.platforms)) ? loanSim.platforms : [];
    const fam = E.platformFamily;
    const byFam = {};
    plats.forEach(p => { if (p && p.id) return; const f = fam(p.name), v = num(p.value), a = num(p.apr); if (!byFam[f]) byFam[f] = { v: 0, va: 0 }; byFam[f].v += v; byFam[f].va += v * a; });
    let total = 0, weighted = 0; const parts = [];
    (state.sleeveParts || []).forEach(sp => {
        const f = byFam[fam(sp.protocol)];
        const apr = (f && f.v > 0) ? f.va / f.v : 0;
        total += sp.value; weighted += sp.value * apr;
        const row = parts.find(x => x.protocol === sp.protocol);
        if (row) row.value += sp.value; else parts.push({ protocol: sp.protocol, value: sp.value, apr });
    });
    return { rate: total > 0 ? weighted / total / 100 : 0, parts: parts.sort((x, y) => y.value - x.value) };
};

// Monthly amounts from the owner's typed contribution plan (Loan Payoff): what goes
// into the positions and what repays the Aave loan.
E.newMoney = function (loanSim) {
    const perMonth = { weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12 };
    let invest = 0, loan = 0;
    ((loanSim && loanSim.contributions) || []).forEach(c => {
        const k = perMonth[c.frequency]; if (!k) return;
        if (c.target === 'loan') loan += num(c.amount) * k; else invest += num(c.amount) * k;
    });
    return { invest, loan };
};

// BTC's own growth rate since tracking began (from the dashboard's price baselines).
E.btcPastGrowth = function (bootstrap) {
    const b = (bootstrap || {}).btc || {}, base = (b.price_baselines || {}).tracking_start_price_usd;
    const start = ((bootstrap || {}).metrics || {}).tracking_start_date, days = num(((bootstrap || {}).metrics || {}).days_tracked);
    if (!(num(base) > 0) || !(num(b.price_usd) > 0) || !(days > 30)) return null;
    return { rate: Math.pow(num(b.price_usd) / num(base), 365 / days) - 1, since: start, from: num(base), to: num(b.price_usd) };
};

/* defaultAssumptions(src, state, mode)
 * mode 'flat' = "if nothing changes" (BTC and house held where they are)
 * mode 'past' = "past growth continues" (BTC and house keep their historical rate)
 * The stablecoin positions run as pools, one per platform (see defaultPools). */
E.defaultAssumptions = function (src, state, mode) {
    const sy = E.sleeveYield(state, src.loanSim), nm = E.newMoney(src.loanSim);
    const past = mode === 'past', bg = E.btcPastGrowth(src.bootstrap);
    const pools = E.defaultPools(state, src.loanSim);
    const a = {
        mode: past ? 'past' : 'flat',
        btcGrowth: past && bg ? bg.rate : 0,
        btcShockPct: 0, btcShockMonths: 12, btcVol: E.BTC_VOL,
        sleeveYield: sy.rate,
        borrowRate: (src.aave && src.aave.borrowApr > 0) ? src.aave.borrowApr : 0.05,
        borrowRateLive: !!(src.aave && src.aave.borrowApr > 0),
        fundReturn: 0,
        houseGrowth: past ? E.HOUSE_PAST_GROWTH : 0,
        vehicleDep: E.VEHICLE_DEPRECIATION,
        newMoneyInvest: nm.invest, newMoneyLoan: nm.loan,
        freedToInvest: true, events: [], horizonMonths: 480,
    };
    // Each platform grows at its own rate (sleeveYield stays as today's average, for display).
    if (pools.length) a.pools = pools;
    return a;
};
// One yield figure for all the positions instead of a rate per platform.
E.useSingleYield = function (a, rate) { a.sleeveYield = num(rate); delete a.pools; return a; };

// The Lab's saved tax settings (lab_state.plan, percentages typed as 28) -> the one tax object
// {enabled, yield, btcGain, pension, houseGain} in decimals. Absent or switched off: every rate is 0.
// A rate left out while the switch is on takes the Lab's starting value (E.TAX_DEFAULTS).
E.taxFrom = function (labPlan) {
    const lp = labPlan || {}, on = lp.taxEnabled === true;
    const pct = (v, d) => (v === undefined || v === null || v === '' || isNaN(Number(v))) ? d : Math.max(0, Number(v)) / 100;
    const D = E.TAX_DEFAULTS;
    return { enabled: on, yield: on ? pct(lp.yieldTaxPct, D.yield) : 0, btcGain: on ? pct(lp.btcGainTaxPct, D.btcGain) : 0,
             pension: on ? pct(lp.pensionTaxPct, D.pension) : 0, houseGain: on ? pct(lp.houseGainTaxPct, D.houseGain) : 0 };
};

// The headline for the saved list, worded exactly as the Simulator words it (from the same rows):
//   "Dollar money $X earning Y% a year"   and   "Earning $A at B% · Idle $C"
// Y = sum(amount x APR) / (earning + idle), B = the same earnings over the earning rows only.
// fmt turns dollars into text (default: whole dollars with a $). null when the state does not come from a list.
E.yieldHeadline = function (state, fmt) {
    if (!state || !Array.isArray(state.yieldRows)) return null;
    const f = fmt || (v => (v < 0 ? '−' : '') + '$' + Math.round(Math.abs(v)).toLocaleString('en-US'));
    let earning = 0, idle = 0, other = 0, yearly = 0;
    state.yieldRows.forEach(r => {
        if (r.group === 'earning') { earning += r.amount; yearly += r.amount * num(r.aprPct) / 100; }
        else if (r.group === 'idle') idle += r.amount;
        else if (r.group === 'other') other += r.amount;
    });
    const dollar = earning + idle, y = dollar > 0 ? yearly / dollar * 100 : 0, b = earning > 0 ? yearly / earning * 100 : 0;
    return { earning, idle, other, dollarMoney: dollar, yearly, weightedAprPct: y, earningAprPct: b,
             title: 'Dollar money ' + f(dollar) + ' earning ' + y.toFixed(1) + '% a year',
             sub: 'Earning ' + f(earning) + ' at ' + b.toFixed(1) + '% · Idle ' + f(idle) };
};

// The owner's single yield figure (percent, or null), as a decimal, when it really is one: the average shown in the
// Lab's box does not count as one. Used by the Lab and the dashboard alike.
E.ownYield = function (state, loanSim, yieldPct) {
    const y = yieldPct;
    if (y === null || y === undefined || isNaN(y)) return null;
    return Math.abs(y / 100 - E.sleeveYield(state, loanSim).rate) >= 0.00005 ? y / 100 : null;
};

// The saved home sale as an engine event: euro amounts become dollars here, once, at fx; a percentage typed as 5 becomes
// 0.05; a blank age means no sale; a blank price means today's value of the owner's half (state.house).
E.HOUSE_DEFAULTS = { costsPct: 5, reinvestPct: 0 };
E.houseEvent = function (h, plan, fx, state) {
    h = h || {};
    const blank = v => v === undefined || v === null || v === '' || (typeof v === 'number' && isNaN(v));
    const age = Number(h.houseSaleAge);
    if (!(age > 0) || !(age > plan.curAge)) return null;
    const priceEur = Number(h.houseSalePriceShare) > 0 ? Number(h.houseSalePriceShare) : null;
    const price = priceEur !== null ? priceEur * fx : state.house;
    if (!(price > 0)) return null;
    const costs = blank(h.houseSaleCostsPct) ? E.HOUSE_DEFAULTS.costsPct : Number(h.houseSaleCostsPct), re = blank(h.houseReinvestPct) ? E.HOUSE_DEFAULTS.reinvestPct : Number(h.houseReinvestPct);
    return { type: 'houseSale', month: Math.max(1, Math.round((age - plan.curAge) * 12)), price, costBasis: Number(h.houseCostBasisShare) > 0 ? Number(h.houseCostBasisShare) * fx : 0,
             costsPct: Math.max(0, costs) / 100, reinvestPct: Math.max(0, re) / 100 };
};

/* inputsFrom(reads) -> { src, state }: the ONE place where what a page has read becomes the engine's inputs.
 * reads: { bootstrap, manualAssets, loanDetails, loanSim, eurUsd, aave, lp (the Lab settings, for the home loan's name),
 *          yieldList (yield_positions_latest, null when nothing is saved), now (optional, for tests) } */
E.inputsFrom = function (r) {
    const src = { bootstrap: r.bootstrap, manualAssets: r.manualAssets, loanDetails: r.loanDetails, loanSim: r.loanSim, eurUsd: r.eurUsd, aave: r.aave,
                  homeLoanLabel: r.lp ? r.lp.homeLoanLabel : r.homeLoanLabel, yieldList: r.yieldList === undefined ? null : r.yieldList };
    if (r.now !== undefined) src.now = r.now;
    return { src, state: E.buildState(src) };
};

/* startingLine(src, state, mode, o) -> the starting line's assumptions, built the same way for the dashboard and the Lab:
 * the default assumptions, the owner's single yield figure if any, the yield guard (a rate above 12% falls to 8% after 12
 * months unless kept on purpose), the saved tax settings and the saved home sale.
 * o: { lp (Lab settings), plan (E.planFrom result), fx, yieldPct (the owner's figure in percent, or null), keepHigh (bool),
 *      invest, loan (USD a month; omit to use the saved contribution plan) } */
E.startingLine = function (src, state, mode, o) {
    o = o || {};
    const a = E.defaultAssumptions(src, state, mode);
    if (o.invest !== undefined && o.invest !== null) a.newMoneyInvest = o.invest;
    if (o.loan !== undefined && o.loan !== null) a.newMoneyLoan = o.loan;
    const own = E.ownYield(state, src.loanSim, o.yieldPct);
    if (own !== null) E.useSingleYield(a, own);
    a.yieldGuard = true;
    a.yieldKeepHigh = !!o.keepHigh;
    if (a.yieldKeepHigh && a.pools) a.pools.forEach(x => { x.keepHigh = true; });
    a.tax = E.taxFrom(o.lp);
    const ev = E.houseEvent(o.lp, o.plan, o.fx, state);
    if (ev) a.events.push(ev);
    return a;
};

// Typical state pension, per month: average yearly gross pay / 14 x years paid in (at most 40) x 2.2%.
E.pensionEstimate = function (avgPayEur, years) { return num(avgPayEur) / 14 * Math.min(num(years), 40) * 0.022; };

// FIRE plan row (fire_plan_get) -> the engine's plan object.
// Optional: labPlan (lab_state.plan: spendEur, pensionMonthly, pensionStartAge and the tax settings)
// and fx (dollars per euro). Euro amounts become dollars here, once, at fx.
E.planFrom = function (firePlan, labPlan, fx) {
    const p = firePlan || {}, lp = labPlan || {}, rate = num(fx) || 1;
    const expense = num(lp.spendEur) > 0 ? num(lp.spendEur) * rate : num(p.desired_annual_expense), swr = num(p.safe_withdrawal_rate_pct);
    const cur = num(p.current_age), ret = num(p.retirement_age);
    return { expense, swr, fireNumber: (expense > 0 && swr > 0) ? expense / (swr / 100) : 0,
             inflation: num(p.inflation_pct) / 100, curAge: cur, retAge: ret,
             retMonth: (ret > cur) ? Math.round((ret - cur) * 12) : 0, saved: !!p.is_saved,
             pensionYearly: Math.max(0, num(lp.pensionMonthly)) * 14 * rate,       // paid 14 times a year
             pensionStartAge: num(lp.pensionStartAge) > 0 ? num(lp.pensionStartAge) : 68,
             tax: E.taxFrom(lp) };
};

/* ---- The euro/dollar rate: ONE fallback and ONE order of preference, the same on every page --------------------------
 * 1. the live rate the page fetched itself,
 * 2. else the rate stored with the newest server reading (each euro row of the saved holdings carries its dollar value and its
 *    euro value; the server's daily reconversion made the first from the second at that day's ECB rate),
 * 3. else this fallback. It is a real ECB reference rate of the date below; refresh both when you touch this file, and keep it
 *    within about 2% of the market. */
E.EUR_USD_FALLBACK = 1.0957;
E.EUR_USD_FALLBACK_DATE = '2026-11-27';
E.FX_OLD_HOURS = 24;   // a rate older than this is flagged on the page

/* The rate stored with the newest server reading: the middle value of dollars-per-euro over every euro row of manual_assets_list
 * (value / original_value), with the time of the server's last reconversion (bootstrap.staleness.fx_refresh.last_success).
 * Returns { rate, at } (at = ms, or null when the time is unknown) or null when there is no euro row to read it from. */
E.storedEurUsd = function (manualAssets, bootstrap) {
    const rs = [];
    (Array.isArray(manualAssets) ? manualAssets : []).forEach(x => {
        if (!x || String(x.currency || '').toUpperCase() !== 'EUR') return;
        const v = Math.abs(num(x.value)), o = Math.abs(num(x.original_value));
        if (v > 0 && o > 0) rs.push(v / o);
    });
    if (!rs.length) return null;
    rs.sort((a, b) => a - b);
    const m = rs.length >> 1, rate = rs.length % 2 ? rs[m] : (rs[m - 1] + rs[m]) / 2;
    if (!(rate > 0.5 && rate < 2)) return null;   // the server's own sanity bound: anything else is a parse problem, not a rate
    const st = bootstrap && bootstrap.staleness && bootstrap.staleness.fx_refresh;
    const t = st && st.last_success ? Date.parse(st.last_success) : NaN;
    return { rate, at: isFinite(t) ? t : null };
};

/* Chooses the rate. o: { live (number or null), liveAt (ms the live rate was fetched), stored (E.storedEurUsd result or null), now (ms) }.
 * Returns { rate, source ('live' | 'stored' | 'fallback'), at, ageHours, old (flag it), flag (short words, only when old), tip (one plain sentence) }. */
E.pickEurUsd = function (o) {
    o = o || {};
    const now = isFinite(o.now) && o.now !== null ? Number(o.now) : Date.now();
    let source, rate, at;
    if (num(o.live) > 0) { source = 'live'; rate = Number(o.live); at = isFinite(o.liveAt) && o.liveAt !== null ? Number(o.liveAt) : now; }
    else if (o.stored && num(o.stored.rate) > 0) { source = 'stored'; rate = Number(o.stored.rate); at = isFinite(o.stored.at) && o.stored.at !== null ? Number(o.stored.at) : null; }
    else { source = 'fallback'; rate = E.EUR_USD_FALLBACK; at = Date.parse(E.EUR_USD_FALLBACK_DATE + 'T00:00:00Z'); }
    const ageHours = at === null ? null : Math.max(0, (now - at) / 3.6e6);
    const old = source === 'fallback' || ageHours === null || ageHours > E.FX_OLD_HOURS;
    const ageText = ageHours === null ? 'of unknown age' : ageHours < 1 ? 'under an hour old' : ageHours < 48 ? Math.round(ageHours) + ' hours old' : Math.round(ageHours / 24) + ' days old';
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const fb = E.EUR_USD_FALLBACK_DATE, fbText = Number(fb.slice(8, 10)) + ' ' + MON[Number(fb.slice(5, 7)) - 1] + ' ' + fb.slice(0, 4);
    const lead = '1 EUR = ' + rate.toFixed(4) + ' USD';
    let tip, flag = '';
    if (source === 'live') { tip = lead + ' \u00b7 live ECB rate, fetched ' + (ageHours < 1 ? 'this session' : ageText.replace(' old', '') + ' ago'); if (old) flag = 'rate ' + ageText; }
    else if (source === 'stored') { tip = lead + ' \u00b7 the live rate could not be loaded; this is the rate the server stored with its last reading (' + ageText + ')'; if (old) flag = 'server rate, ' + ageText; }
    else { tip = lead + ' \u00b7 approximate: neither a live nor a stored rate was available, so a fixed ECB rate from ' + fbText + ' is used'; flag = 'approximate rate'; }
    return { rate, source, at, ageHours, old, flag, tip };
};

root.ZhEngine = E;
if (typeof module !== 'undefined' && module.exports) module.exports = E;
})(typeof window !== 'undefined' ? window : globalThis);
