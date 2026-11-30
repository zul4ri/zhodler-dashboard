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
 *   {type:'sellBtc', pct, to, toPool}   sell pct% of the BTC held then; proceeds to 'loan' (rest to positions) or 'invest'. What goes to the
 *       positions is shared between the pools by their newPct, unless toPool (a pool NAME) names a pool: then all of it goes to the first
 *       such pool. A toPool that names no pool (or a run without pools) is ignored.
 *       Output for both sale events: out.btcSales[] = {month, type, qty, price, gross, tax, toLoan, toPositions, pool, poolMissing,
 *       btcBefore, btcAfter, debtBefore, debtAfter, clearPct} (only when a sale event is used). gross = qty x price = tax + toLoan + toPositions
 *       (sellBtcRepay: the tax is taken from the positions, so toPositions is 0). pool = the pool that got the left-over (else null);
 *       poolMissing = toPool was asked for but not found; clearPct = the percent of the BTC held just before the sale whose after-tax
 *       money equals the Aave loan then (null when there is no loan; may be above 100).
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
 * Stage 2 (Portfolio Map), all optional; without them nothing below changes and no new key is added to the result:
 *   rwParts [{kind, value, ret, newPct}]  the Real-World side as parts (value in dollars, ret = yearly return as a decimal, 0 unless typed:
 *       there is no forecast, newPct = share of the Real-World money added each month). When given they REPLACE state.fund inside the run.
 *   newMoneyRW (USD a month)  new money for the Real-World side (into the parts by newPct, or into the fund); it is money in ('moneyIn').
 *   btcLadder {start, step, stepPct, of, floorPct, rearm, proceeds, baseQty}  sell BTC in steps. Step i is reached when the month-end price is
 *       at or above start + i x step. Each step sells stepPct percent of the BTC held on the start date (of 'start', baseQty or today's holding)
 *       or of the holding at that time (of 'now'), never taking the holding below floorPct percent of the start-date holding. One-way unless
 *       rearm (a step is armed again once a month-end price is below it). It runs after the month's events and before the forced-close check,
 *       with sellBtc's tax rule (btcGain on the gain over today's price, taken from the sale cash); the tax and the sale go to the 'btcSale'
 *       bucket. proceeds 'level' (each step repays the same share of the loan as the share of BTC sold, so the forced-close price does not move;
 *       the rest goes to the Real-World side), 'loan' (everything repays the loan first), 'realWorld' or 'rw' (nothing repays the loan).
 *       Sales are counted at MONTH-END prices (the within-month bridge is not applied to ladder steps), so a run slightly undercounts steps.
 *       A step is a proposal in real life; here it is assumed confirmed.
 *   Output with any of the three (or a.sides): crypto[m] and rw[m] (the two sides, adding up to pot[m]); with btcLadder: ladder[] =
 *       {month, n, trigger, price, qty, gross, tax, toLoan, toRw, btcAfter, debtAfter, fcBefore, fcAfter} and ladderInfo; with rwParts: rwParts[]
 *       = {kind, balance} at the end.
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
    // Stage 2 inputs (all optional)
    const rwp = Array.isArray(a.rwParts) ? a.rwParts.map(p => ({ kind: String(p && p.kind || 'other'), bal: Math.max(0, num(p && p.value)), g: Math.pow(1 + num(p && p.ret), 1 / 12), share: Math.max(0, num(p && p.newPct)) / 100 })) : null;
    if (rwp) {
        if (!rwp.length) rwp.push({ kind: 'other', bal: 0, g: 1, share: 1 });
        const sh = rwp.reduce((t, p) => t + p.share, 0);
        rwp.forEach((p, i) => { p.share = sh > 0 ? p.share / sh : (i === 0 ? 1 : 0); });          // money added is always placed in full
        fund = rwp.reduce((t, p) => t + p.bal, 0);                // the parts replace state.fund
    }
    const rwSum = () => rwp.reduce((t, p) => t + p.bal, 0);
    const rwAdd = x => { if (!rwp) fund += x; else { rwp.forEach(p => { p.bal += x * p.share; }); fund = rwSum(); } };
    const LAD = a.btcLadder && typeof a.btcLadder === 'object' ? a.btcLadder : null;
    let lad = null;
    if (LAD) {
        const base = num(LAD.baseQty) > 0 ? num(LAD.baseQty) : qty, sp = Math.max(0, num(LAD.stepPct)) / 100, fp = Math.min(100, Math.max(0, num(LAD.floorPct))) / 100, ofNow = LAD.of === 'now';
        const n = sp > 0 ? (ofNow ? 200 : Math.max(0, Math.floor((1 - fp) / sp + 1e-9))) : 0;
        lad = { base, sp, floorQty: base * fp, stepQty: base * sp, ofNow, rearm: !!LAD.rearm, prices: [], done: [],
                proceeds: LAD.proceeds === 'loan' ? 'loan' : (LAD.proceeds === 'realWorld' || LAD.proceeds === 'rw') ? 'rw' : 'level' };
        for (let i = 0; i < n; i++) { lad.prices.push(num(LAD.start) + i * num(LAD.step)); lad.done.push(false); }
    }
    const stage2 = !!(rwp || LAD || num(a.newMoneyRW) !== 0 || a.sides);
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
    if (stage2) { out.crypto = []; out.rw = []; }
    if (lad) { out.ladder = []; out.ladderInfo = { baseQty: lad.base, stepQty: lad.stepQty, floorQty: lad.floorQty, nSteps: lad.prices.length, prices: lad.prices.slice(), proceeds: lad.proceeds }; }
    const snap = m => {
        const p = priceAt(m), btcV = qty * p;
        const tl = loans.reduce((s, l) => s + l.bal, 0), hl = loans.reduce((s, l) => s + (l.isHome ? l.bal : 0), 0);
        const pot = btcV + sleeves + oc + fund - debt;
        out.btcPrice.push(p); out.btcQty.push(qty); out.btcValue.push(btcV); out.sleeves.push(sleeves);
        out.aaveDebt.push(debt); out.tradfiDebt.push(tl + other);
        out.pot.push(pot); out.netWorth.push(pot + cash + house + veh - tl - other);
        if (stage2) { out.crypto.push(btcV + sleeves + oc - debt); out.rw.push(fund); }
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
    // One line of out.btcSales for a sellBtc / sellBtcRepay event; called right after the sale, so qty and debt are the "after" values.
    // clearPct = the share of the BTC held before the sale that, sold at this month's price after tax, would just equal the loan then.
    const saleRecord = (m, type, q, p, tax, toLoan, toPositions, pool, poolMissing, btcBefore, debtBefore) => {
        const netPerBtc = p - Math.max(0, p - num(state.btcPrice)) * tBtc, den = btcBefore * netPerBtc;
        return { month: m, type, qty: q, price: p, gross: q * p, tax, toLoan, toPositions, pool, poolMissing, btcBefore, btcAfter: qty,
                 debtBefore, debtAfter: debt, clearPct: debtBefore > 0 && den > 0 ? debtBefore / den * 100 : null };
    };
    snap(0);
    for (let m = 1; m <= H; m++) {
        const p = priceAt(m);
        if (fl) { FLOW_KEYS.forEach(k => fl[k].push(0)); fl.btcMove[m] = qty * (p - priceAt(m - 1)); wPrev = potAt(p); }
        const s0 = sleeves, f0 = fund, d0 = debt;
        // 1. rates and wear
        if (pools) { pools.forEach(p => { p.bal *= afterTax(m <= p.until ? p.f : p.f2); }); sleeves = poolSum(); } else sleeves *= afterTax(1 + (m > G.months ? syLate : sy));
        if (rwp) { rwp.forEach(q => { q.bal *= afterTax(q.g); }); fund = rwSum(); } else fund *= afterTax(fg);
        debt *= 1 + brAt(m); house *= hg; veh *= vd;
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
        if (num(a.newMoneyRW) !== 0) rwAdd(num(a.newMoneyRW));
        if (fl) mark('moneyIn', p);
        // 4. one-off events
        events.forEach(ev => {
            if (ev.month !== m) return;
            if (ev.type === 'cash') move(num(ev.amount));
            else if (ev.type === 'sellBtcRepay') {
                const btcBefore = qty, debtBefore = debt;
                const q = Math.min(qty, debt * (ev.fraction === undefined ? 1 : num(ev.fraction)) / p);
                qty -= q; debt -= q * p;
                let taxPaid = 0;
                if (tBtc > 0) { const t = q * Math.max(0, p - num(state.btcPrice)) * tBtc; if (t > 0) { move(-t); taxPaid = t; } }   // tax on the gain, taken from the positions
                (out.btcSales = out.btcSales || []).push(saleRecord(m, 'sellBtcRepay', q, p, taxPaid, q * p, 0, null, false, btcBefore, debtBefore));
            } else if (ev.type === 'sellBtc') {
                const btcBefore = qty, debtBefore = debt;
                const q = Math.min(qty, qty * num(ev.pct) / 100);
                let cashIn = q * p; qty -= q;
                let taxPaid = 0, paidLoan = 0, poolName = null, poolMissing = false;
                if (tBtc > 0) { taxPaid = q * Math.max(0, p - num(state.btcPrice)) * tBtc; cashIn -= taxPaid; }     // tax on the gain, taken from the sale cash
                if (ev.to === 'loan') { const pay = Math.min(debt, cashIn); debt -= pay; cashIn -= pay; paidLoan = pay; }
                const wantPool = typeof ev.toPool === 'string' && ev.toPool !== '';
                const target = wantPool && pools && cashIn > 0 ? pools.find(x => !x.idle && x.name === ev.toPool) : null;
                if (target) { target.bal += cashIn; sleeves = poolSum(); poolName = target.name; }
                else move(cashIn);
                if (wantPool && !(pools && pools.some(x => !x.idle && x.name === ev.toPool))) poolMissing = true;
                (out.btcSales = out.btcSales || []).push(saleRecord(m, 'sellBtc', q, p, taxPaid, paidLoan, cashIn, poolName, poolMissing, btcBefore, debtBefore));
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
        // 4b. the BTC ladder (stage 2): steps reached at this month-end price, after the events and before the forced-close check
        if (lad) {
            let sold = false;
            for (let i = 0; i < lad.prices.length; i++) {
                if (!(p >= lad.prices[i])) { if (lad.rearm) lad.done[i] = false; continue; }
                if (lad.done[i]) continue;
                lad.done[i] = true;
                const q = Math.min(lad.ofNow ? qty * lad.sp : lad.stepQty, qty - lad.floorQty);
                if (!(q > 1e-12)) continue;                                 // at the floor: nothing to sell
                const fcBefore = debt > 0 && qty > 0 ? debt / (lt * qty) : null, qBefore = qty, gross = q * p;
                let cashIn = gross, tax = 0; qty -= q;
                if (tBtc > 0) { tax = q * Math.max(0, p - num(state.btcPrice)) * tBtc; cashIn -= tax; }      // sellBtc's rule
                let toLoan = 0;
                if (debt > 0) toLoan = Math.max(0, Math.min(debt, cashIn, lad.proceeds === 'loan' ? Infinity : lad.proceeds === 'rw' ? 0 : debt * q / qBefore));
                debt -= toLoan; cashIn -= toLoan; rwAdd(cashIn);
                out.ladder.push({ month: m, n: i + 1, trigger: lad.prices[i], price: p, qty: q, gross, tax, toLoan, toRw: cashIn, btcAfter: qty, debtAfter: debt, fcBefore, fcAfter: debt > 0.005 && qty > 0 ? debt / (lt * qty) : null });
                out.events.push({ month: m, type: 'ladder', n: i + 1 });
                sold = true;
            }
            if (sold) { cleared(m); if (fl) mark('btcSale', p); }
        }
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
    if (rwp) out.rwParts = rwp.map(q => ({ kind: q.kind, balance: q.bal }));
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
    if (a.btcLadder) res.lad = new Int16Array(count);       // the month of the first ladder step (0 = none); only when the replayed case has a ladder
    for (let i = 0; i < count; i++) {
        const draws = E.mcDraws(seed, from + i, H), o = E.mcCase(state, a, mean, draws, bridge);
        res.pots.set(o.pot, i * (H + 1));
        res.liq[i] = o.liqMonth === null ? 0 : o.liqMonth;
        if (res.lad) res.lad[i] = o.ladder && o.ladder.length ? o.ladder[0].month : 0;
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
    if (P0.lad) {      // only when the replayed case has a BTC ladder: how often a step fired within 12 / 24 months (month-end prices, so a slight undercount)
        out.ladder12 = share((c, i) => c.lad[i] > 0 && c.lad[i] <= 12 ? 1 : 0);
        out.ladder24 = share((c, i) => c.lad[i] > 0 && c.lad[i] <= 24 ? 1 : 0);
    }
    out.moe = { reached: out.reached === null ? null : moe(out.reached), liq: moe(out.liq), liq12: moe(out.liq12), ahead: out.ahead === null ? null : moe(out.ahead) };
    if (P0.lad) { out.moe.ladder12 = moe(out.ladder12); out.moe.ladder24 = moe(out.ladder24); }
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
        if (d && left > 0 && d.updated_at && d.auto_reduce !== true) {           // months typed once and never counted down: take off the months since (a loan that goes down by itself is counted down in the database already)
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

/* ---- The Portfolio Map, stage 1 (map.html): pure helpers ------------------------------------------------------------------
 * Everything below is a VIEW of the figures the engine already has, or closed-form arithmetic. Nothing here changes simulate,
 * defaultAssumptions, buildState or worth, and nothing here touches the network or the page.
 *   - The portfolio is cut into two SIDES: Crypto (BTC, stablecoins, other crypto, minus the Aave loan) and Real-World (the manual
 *     investments, plus any tokenised gold). The two sides always add up to worth(state).pot.
 *   - The two limit tests: Crypto runs simulate as it is (12 months on the Lab's "does badly" BTC line, no new money, a stablecoin
 *     haircut as an ordinary one-off event) and a fall of BTC to a quarter of its price in 3 months (a btcPath); Real-World is
 *     closed form from E.PART_KINDS.
 * Losses are positive fractions of the side's value today (0.25 = a 25% loss). Settings are the saved lab_state.portfolio
 * (percentages typed as 25; euros typed as euros); every function accepts them raw and cleans them with portfolioClean. */
E.GOLD_TOKENS = ['PAXG', 'XAUT'];
E.isGoldToken = function (s) { return E.GOLD_TOKENS.includes(String(s === undefined || s === null ? '' : s).toUpperCase()); };
// Past stablecoin slips used as the stablecoin figures in the tests: one vault haircut (Nov 2025) and the worst slip on record (USDC at $0.88 in 2023).
E.STABLE_HAIRCUT = { bad: 0.035, crash: 0.12 };
// The crash test for BTC: a fall to a quarter of today's price within 3 months (the worst calendar year was about -74%).
E.BTC_CRASH = { to: 0.25, months: 3 };

/* The parts, one fact-sheet entry per kind. bad / crash = loss in an ordinary bad year / a harsh crash (positive fractions, null =
 * typed by the owner); *Label = how sure: 'measured' (from past data), 'estimated' (a judgement from data) or 'assumed' (a plain
 * assumption); *Note = where it comes from. */
E.PART_KINDS = {
    btc: { side: 'crypto', name: 'BTC', job: 'Growth', earns: 'upside', earnsText: 'Upside only (price)',
        bad: 1 - Math.exp(-E.Z_BAND * E.BTC_VOL), badLabel: 'estimated', badNote: 'a 1-in-10 year at the usual swing size (' + Math.round(E.BTC_VOL * 100) + '% a year, ' + E.BTC_VOL_SOURCE + ')',
        crash: 0.75, crashLabel: 'measured', crashNote: 'BTC’s worst calendar year was about −74%',
        expected: 'No forecast.', expectedLabel: 'assumed', exit: 'Minutes. Swap cost about 0.05% to 0.3% (estimate). Tax 0% on coins held over a year, otherwise 28%.', automatable: 'No' },
    loan: { side: 'crypto', name: 'Aave loan', job: 'Leverage', earns: 'cost', earnsText: 'Costs',
        bad: null, badLabel: 'estimated', badNote: 'it magnifies the BTC loss', crash: null, crashLabel: 'estimated', crashNote: 'it magnifies the BTC loss',
        expected: 'Cost is the live borrow rate.', expectedLabel: 'live', exit: 'Repay any time, no fee.', automatable: 'No' },
    stableEarning: { side: 'crypto', name: 'Stablecoins earning', job: 'Income', earns: 'earns', earnsText: 'Earns',
        bad: E.STABLE_HAIRCUT.bad, badLabel: 'measured', badNote: 'one past vault haircut (Nov 2025)', crash: E.STABLE_HAIRCUT.crash, crashLabel: 'measured', crashNote: 'a past stablecoin slip (USDC at $0.88 in 2023)',
        expected: 'From your saved yield list.', expectedLabel: 'estimated', exit: 'Hours. A fixed-term position can cost a fraction of a percent to leave early. Swaps between crypto are untaxed.', automatable: 'Not yet' },
    stableIdle: { side: 'crypto', name: 'Stablecoins idle', job: 'Buffer', earns: 'none', earnsText: 'Earns nothing, no upside',
        bad: E.STABLE_HAIRCUT.bad, badLabel: 'measured', badNote: 'one past vault haircut (Nov 2025)', crash: E.STABLE_HAIRCUT.crash, crashLabel: 'measured', crashNote: 'a past stablecoin slip (USDC at $0.88 in 2023)',
        expected: 'None.', expectedLabel: 'assumed', exit: 'Hours.', automatable: 'No' },
    otherCrypto: { side: 'crypto', name: 'Other crypto', job: 'Upside', earns: 'upside', earnsText: 'Upside only (held flat)',
        bad: null, badLabel: 'typed', badNote: 'typed by you (held flat in the tests until you type one)', crash: null, crashLabel: 'typed', crashNote: 'typed by you (held flat in the tests until you type one)',
        expected: 'None assumed.', expectedLabel: 'assumed', exit: 'Minutes to hours.', automatable: 'No' },
    strategies: { side: 'crypto', name: 'Strategies', job: 'Income', earns: 'empty', earnsText: 'Empty. Paper only',
        bad: null, badLabel: null, badNote: '', crash: null, crashLabel: null, crashNote: '',
        expected: 'Nothing yet.', expectedLabel: null, exit: 'n/a', automatable: 'Only after a strategy passes its test' },
    shares: { side: 'rw', name: 'Shares', job: 'Growth', earns: 'upside', earnsText: 'Upside only',
        bad: 0.175, badLabel: 'measured', badNote: 'the held fund’s worst year since 2016', crash: 0.55, crashLabel: 'assumed', crashNote: 'the plan’s figure for shares (a fund’s own stress case can be −75%)',
        expected: 'No forecast.', expectedLabel: 'assumed', exit: 'A few working days. A fee can apply to units held under a year. 28% tax on the gain, less a holding discount.', automatable: 'No' },
    safe: { side: 'rw', name: 'Safe money', job: 'Protection', earns: 'earns', earnsText: 'Earns about 2% to 2.75% a year',
        bad: 0, badLabel: 'estimated', badNote: 'money-market and savings products', crash: 0, crashLabel: 'assumed', crashNote: 'money-market and savings products',
        expected: '2% to 2.75% a year', expectedLabel: 'estimated', exit: 'Same day (money-market fund) to 3 months (savings certificates). 28% tax on interest.', automatable: 'No' },
    gold: { side: 'rw', name: 'Gold', job: 'Protection', earns: 'upside', earnsText: 'Upside only',
        bad: 0.10, badLabel: 'estimated', badNote: 'a judgement from past gold years', crash: 0.20, crashLabel: 'assumed', crashNote: 'the plan’s figure (gold fell 37% at its worst since 2011)',
        expected: 'No forecast. Cost about 0.12% a year (ETC).', expectedLabel: 'assumed', exit: 'Same day. 28% on the gain (ETC). Tax on tokenised gold: ask a tax adviser.', automatable: 'No' },
    commodities: { side: 'rw', name: 'Commodities', job: 'Protection', earns: 'upside', earnsText: 'Upside only',
        bad: 0.15, badLabel: 'estimated', badNote: 'a judgement', crash: 0.50, crashLabel: 'assumed', crashNote: 'the plan’s figure',
        expected: 'No forecast. Cost about 0.34% a year.', expectedLabel: 'assumed', exit: 'Same day.', automatable: 'No' },
    realestate: { side: 'rw', name: 'Real estate (listed)', job: 'Growth', earns: 'typed', earnsText: 'Typed',
        bad: 0.175, badLabel: 'assumed', badNote: 'assumed equal to shares', crash: 0.55, crashLabel: 'assumed', crashNote: 'assumed equal to shares',
        expected: 'Typed by you.', expectedLabel: 'assumed', exit: 'Same day for listed funds.', automatable: 'No' },
    other: { side: 'rw', name: 'Other', job: 'Typed', earns: 'typed', earnsText: 'Typed',
        bad: 0.175, badLabel: 'assumed', badNote: 'no source: the shares figure is used until you type one', crash: 0.55, crashLabel: 'assumed', crashNote: 'no source: the shares figure is used until you type one',
        expected: 'Typed by you.', expectedLabel: 'assumed', exit: 'Typed by you.', automatable: 'No' },
};
E.RW_KINDS = ['shares', 'safe', 'gold', 'commodities', 'realestate', 'other'];

/* The saved settings (lab_state.portfolio). portfolioClean(raw) returns the full, valid shape whatever it is given: a missing
 * block, a missing or unknown key, a wrong type, a number out of range. Unknown keys are simply not returned (the page keeps
 * them when it saves). Percentages are typed as 25 (not 0.25); euros are euros. */
E.PORTFOLIO_DEFAULTS = {
    target: { rwShare: 25, months: 24 },
    start: { date: '2026-12-01', rwShare: null, btcQty: null, frozenAt: null },
    startControlled: { rw: null, crypto: null },
    monthlyLog: [],
    safety: { amber: 0.20, red: 0.13, amberShare: 0.5 },
    nudge: 0.20,
    cryptoMoneyTo: 'auto',
    linePace: 'path',
    limits: { cryptoBad: 25, rwCrash: 20, rwBad: 15 },
    money: { amount: null, min: 200, max: 1250, minAct: 100 },
    mix: { shares: 30, gold: 15, safe: 55 },
    fundKind: 'shares',
    idleReason: '',
    otherCrypto: { badPct: null, crashPct: null },
    parts: [],
    ladder: { first: 85000, spacing: 5000, stepPct: 5, floorPct: 70, oneWay: true, proceeds: 'level', log: [] },
};
E.portfolioClean = function (raw) {
    const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}, D = E.PORTFOLIO_DEFAULTS;
    const grp = k => (r[k] && typeof r[k] === 'object' && !Array.isArray(r[k])) ? r[k] : {};
    const n = (v, d, lo, hi) => { const x = (v === null || v === undefined || v === '' || typeof v === 'boolean') ? NaN : Number(v); return isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
    const dateOk = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && isFinite(Date.parse(s + 'T00:00:00Z'));
    const t = grp('target'), st = grp('start'), li = grp('limits'), mo = grp('money'), mx = grp('mix'), oc = grp('otherCrypto'), ld = grp('ladder');
    const min = n(mo.min, D.money.min, 0, 1e7), max = Math.max(min, n(mo.max, D.money.max, 0, 1e7));
    const amountRaw = n(mo.amount, null, 0, 1e9);
    const parts = (Array.isArray(r.parts) ? r.parts : []).slice(0, 40).filter(p => p && typeof p === 'object').map((p, i) => ({
        id: typeof p.id === 'string' && p.id ? p.id.slice(0, 40) : 'p' + (i + 1),
        kind: E.RW_KINDS.includes(p.kind) ? p.kind : 'other', valueEur: n(p.valueEur, 0, 0, 1e9), date: dateOk(p.date) ? p.date : '',
        reason: typeof p.reason === 'string' ? p.reason.slice(0, 200) : '', badPct: n(p.badPct, null, 0, 100), crashPct: n(p.crashPct, null, 0, 100) }));
    const log = (Array.isArray(ld.log) ? ld.log : []).filter(e => e && typeof e === 'object' && (e.status === 'done' || e.status === 'skip') && Number(e.price) > 0)
        .map(e => ({ price: Number(e.price), status: e.status, at: typeof e.at === 'string' ? e.at.slice(0, 40) : '' }));
    return {
        target: { rwShare: n(t.rwShare, D.target.rwShare, 0, 100), months: Math.round(n(t.months, D.target.months, 1, 240)) },
        startControlled: { rw: n(grp('startControlled').rw, null, 0, 1e12), crypto: n(grp('startControlled').crypto, null, -1e12, 1e12) },
        monthlyLog: (Array.isArray(r.monthlyLog) ? r.monthlyLog : []).filter(e => e && typeof e === 'object').slice(0, 600),
        safety: { amber: n(grp('safety').amber, D.safety.amber, 0, 1), red: n(grp('safety').red, D.safety.red, 0, 1), amberShare: n(grp('safety').amberShare, D.safety.amberShare, 0, 1) },
        nudge: n(r.nudge, D.nudge, 0, 1),
        cryptoMoneyTo: typeof r.cryptoMoneyTo === 'string' && r.cryptoMoneyTo ? r.cryptoMoneyTo.slice(0, 20) : D.cryptoMoneyTo,
        linePace: typeof r.linePace === 'string' && r.linePace ? r.linePace.slice(0, 20) : D.linePace,
        start: { date: dateOk(st.date) ? st.date : D.start.date, rwShare: n(st.rwShare, null, 0, 1), btcQty: n(st.btcQty, null, 0, 1e9), frozenAt: typeof st.frozenAt === 'string' ? st.frozenAt.slice(0, 40) : null },
        limits: { cryptoBad: n(li.cryptoBad, D.limits.cryptoBad, 0, 100), rwCrash: n(li.rwCrash, D.limits.rwCrash, 0, 100), rwBad: n(li.rwBad, D.limits.rwBad, 0, 100) },
        money: { amount: amountRaw === null ? null : Math.min(max, Math.max(min, amountRaw)), min, max, minAct: n(mo.minAct, D.money.minAct, 0, 1e7) },
        mix: { shares: n(mx.shares, D.mix.shares, 0, 100), gold: n(mx.gold, D.mix.gold, 0, 100), safe: n(mx.safe, D.mix.safe, 0, 100) },
        fundKind: E.RW_KINDS.includes(r.fundKind) ? r.fundKind : D.fundKind,
        idleReason: typeof r.idleReason === 'string' ? r.idleReason.slice(0, 200) : '',
        otherCrypto: { badPct: n(oc.badPct, null, 0, 100), crashPct: n(oc.crashPct, null, 0, 100) },
        parts,
        ladder: { first: n(ld.first, D.ladder.first, 1, 1e9), spacing: n(ld.spacing, D.ladder.spacing, 1, 1e9), stepPct: n(ld.stepPct, D.ladder.stepPct, 0.1, 100),
                  floorPct: n(ld.floorPct, D.ladder.floorPct, 0, 100), baseQty: n(ld.baseQty, null, 0, 1e9), oneWay: ld.oneWay !== false,
                  proceeds: ['level', 'loan', 'rw'].includes(ld.proceeds) ? ld.proceeds : D.ladder.proceeds, log },
    };
};
// Whole months from a date (YYYY-MM-DD) to now (ms); 0 before the date.
E.monthsSince = function (dateStr, nowMs) {
    const a = new Date(String(dateStr) + 'T00:00:00Z'), b = new Date(nowMs === undefined || nowMs === null ? Date.now() : nowMs);
    if (isNaN(a.getTime()) || isNaN(b.getTime()) || b < a) return 0;
    let m = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
    if (b.getUTCDate() < a.getUTCDate()) m -= 1;
    return Math.max(0, m);
};
/* The target line: the Real-World share runs straight from its share on the start date to the goal at the end of the period.
 * waypoint(m, { start (fraction), goal (fraction, 0.25), months (24) }) -> the share the line asks for in month m. */
E.waypoint = function (m, o) {
    o = o || {};
    const start = num(o.start), goal = o.goal === undefined || o.goal === null ? 0.25 : num(o.goal), months = num(o.months) > 0 ? num(o.months) : 24;
    const k = Math.min(1, Math.max(0, num(m) / months));
    return start + (goal - start) * k;
};

/* sides(state, src, settings) -> the portfolio cut into Crypto and Real-World (a view; nothing is changed or recomputed).
 *   crypto.value = BTC + stablecoins + other crypto - Aave loan (tokenised gold taken out); rw.value = the manual investments + tokenised gold;
 *   pot = crypto.value + rw.value = worth(state).pot, whatever the rows say. Each part: { id, kind, name, value, ... } in dollars.
 * The Real-World parts are the dashboard's manual-investment rows (kind from settings.fundKind, "shares" at first) with the parts typed in
 * the settings carved out of them in the order typed (a typed value above what the dashboard holds is capped and reported in rw.typedOver),
 * so money typed on the Map can never be counted twice. src is the same object inputsFrom returns (it carries the rows and the rate). */
E.sides = function (state, src, settings) {
    const s = state || {}, P = E.portfolioClean(settings), fx = (src && num(src.eurUsd)) || 1;
    const qty = num(s.btcQty), price = num(s.btcPrice), debt = num(s.aaveDebt), sleeves = num(s.sleeves), oc = num(s.otherCrypto), fund = num(s.fund);
    const sp = Array.isArray(s.sleeveParts) ? s.sleeveParts : [];
    const goldS = Math.min(sleeves, Math.max(0, sp.reduce((t, p) => t + (E.isGoldToken(p.asset) ? num(p.value) : 0), 0)));
    const goldO = Math.min(oc, Math.max(0, Array.isArray(s.yieldRows) ? s.yieldRows.reduce((t, r) => t + (r.group === 'other' && E.isGoldToken(r.token) ? num(r.amount) : 0), 0) : 0));
    const sleevesNG = sleeves - goldS, otherNG = oc - goldO, btcValue = qty * price;
    // stablecoins: earning (a rate above 0) and idle (the rest)
    let earning = 0, yearly = 0, allLive = true, aboveGuard = false, fromList = Array.isArray(s.yieldRows);
    if (fromList) {
        s.yieldRows.forEach(r => { if (E.isGoldToken(r.token) || r.group !== 'earning') return; earning += r.amount; yearly += r.amount * num(r.aprPct) / 100; if (r.source !== 'live') allLive = false; if (r.aboveGuard) aboveGuard = true; });
    } else {
        const apr = {}; E.sleeveYield(s, src && src.loanSim).parts.forEach(x => { apr[x.protocol] = x.apr; });
        sp.forEach(p => { if (E.isGoldToken(p.asset)) return; const a = num(apr[p.protocol]); if (a > 0) { earning += num(p.value); yearly += num(p.value) * a / 100; } });
        allLive = false;
    }
    earning = Math.min(earning, sleevesNG);
    const idle = sleevesNG - earning;
    const kf = (kind, over) => { const k = E.PART_KINDS[kind]; return Object.assign({ kind, name: k.name, job: k.job, bad: k.bad, badLabel: k.badLabel, badNote: k.badNote, crash: k.crash, crashLabel: k.crashLabel, crashNote: k.crashNote }, over || {}); };
    const lt = s.aaveLT || E.AAVE_LIQ_THRESHOLD_DEFAULT;
    const cparts = [
        kf('btc', { id: 'btc', value: btcValue, qty, price }),
        kf('loan', { id: 'loan', value: -debt, indent: true, liqPrice: E.liquidationPrice(s), lt }),
        kf('stableEarning', { id: 'earning', value: earning, aprPct: earning > 0 ? yearly / earning * 100 : 0, rateLive: fromList && allLive, fromList, aboveGuard }),
        kf('stableIdle', { id: 'idle', value: idle, reason: P.idleReason.trim() }),
        kf('otherCrypto', { id: 'other', value: otherNG, bad: P.otherCrypto.badPct === null ? null : P.otherCrypto.badPct / 100, crash: P.otherCrypto.crashPct === null ? null : P.otherCrypto.crashPct / 100,
            badLabel: P.otherCrypto.badPct === null ? 'assumed' : 'typed', crashLabel: P.otherCrypto.crashPct === null ? 'assumed' : 'typed' }),
        kf('strategies', { id: 'strategies', value: 0 }),
    ];
    const cryptoValue = btcValue + sleevesNG + otherNG - debt;
    // Real-World: the dashboard's manual-investment rows, then the typed parts carved out of them, then tokenised gold
    const rows = [], hs = src && src.bootstrap && Array.isArray(src.bootstrap.holdings) ? src.bootstrap.holdings : [];
    hs.forEach(h => {
        if (h.position_type === 'borrow') return;
        const v = num(h.usd_value), manual = h.protocol === 'manual';
        if (!manual && h.scope_class === 'crypto') return;
        if (manual) { if (['real_estate', 'motorbike', 'vehicle', 'bank'].includes(h.account_type)) return; rows.push({ label: String(h.account_label || h.asset || 'Investment'), value: v }); }
        else if (v > 0) rows.push({ label: String(h.account_label || h.asset || 'Investment'), value: v });
    });
    if (!(Math.abs(rows.reduce((t, r) => t + r.value, 0) - fund) <= 0.005)) { rows.length = 0; if (fund !== 0) rows.push({ label: 'Recorded investments', value: fund }); }
    const left = rows.map(r => r.value);
    let room = left.reduce((t, v) => t + Math.max(0, v), 0), typedOver = 0;
    const tparts = P.parts.map(tp => {
        const want = tp.valueEur * fx, take = Math.min(want, room);
        typedOver += want - take; room -= take;
        let need = take; for (let i = 0; i < left.length && need > 1e-9; i++) { const c = Math.min(need, Math.max(0, left[i])); left[i] -= c; need -= c; }
        return kf(tp.kind, { id: tp.id, value: take, source: 'typed', date: tp.date, reason: tp.reason, asked: want,
            bad: tp.badPct === null ? E.PART_KINDS[tp.kind].bad : tp.badPct / 100, crash: tp.crashPct === null ? E.PART_KINDS[tp.kind].crash : tp.crashPct / 100,
            badLabel: tp.badPct === null ? E.PART_KINDS[tp.kind].badLabel : 'typed', crashLabel: tp.crashPct === null ? E.PART_KINDS[tp.kind].crashLabel : 'typed' });
    });
    const rparts = [];
    rows.forEach((r, i) => { if (Math.abs(left[i]) > 0.005) rparts.push(kf(P.fundKind, { id: 'row' + i, name: r.label, value: left[i], source: 'dashboard' })); });
    tparts.forEach(p => rparts.push(p));
    if (goldS + goldO > 0) rparts.push(kf('gold', { id: 'goldtoken', name: 'Gold (tokenised)', value: goldS + goldO, source: 'gold token' }));
    const rwValue = fund + goldS + goldO, pot = cryptoValue + rwValue;
    return { pot, share: pot > 0 ? rwValue / pot : null, fx,
        crypto: { value: cryptoValue, btcValue, debt, sleeves: sleevesNG, otherCrypto: otherNG, earning, idle, others: sleevesNG + otherNG, goldMoved: goldS + goldO, parts: cparts },
        rw: { value: rwValue, parts: rparts, typedOver, goldToken: goldS + goldO } };
};

// A copy of the state with only the Crypto side in it (tokenised gold, the fund, cash, the home and the bank loans left out), for the Crypto tests.
E.cryptoState = function (state, sd) {
    const s = Object.assign({}, state);
    s.sleeves = sd.crypto.sleeves; s.otherCrypto = sd.crypto.otherCrypto; s.fund = 0; s.cash = 0; s.house = 0; s.vehicles = 0; s.otherDebt = 0; s.loans = [];
    if (Array.isArray(s.sleeveParts)) s.sleeveParts = s.sleeveParts.filter(p => !E.isGoldToken(p.asset));
    if (Array.isArray(s.yieldRows)) s.yieldRows = s.yieldRows.filter(r => !E.isGoldToken(r.token));
    return s;
};

/* limitFall(cryptoState, limit) -> the fall in BTC's price (a fraction) at which the Crypto side has lost `limit` of its value, all else equal
 * (stablecoins unchanged, the Aave loan force-closed with its penalty if the price falls through the forced-close price). null when the
 * side is worth nothing or never loses that much. */
E.limitFall = function (state, limit) {
    const q = num(state.btcQty), p = num(state.btcPrice), d = num(state.aaveDebt), lt = state.aaveLT || E.AAVE_LIQ_THRESHOLD_DEFAULT, others = num(state.sleeves) + num(state.otherCrypto);
    const v0 = q * p + others - d;
    if (!(v0 > 0) || !(limit > 0) || !(q * p > 0)) return null;
    const after = f => {
        const px = p * (1 - f); let qq = q, dd = d;
        if (dd > 0 && dd >= lt * qq * px) { const sold = Math.min(qq, dd * (1 + E.AAVE_LIQ_PENALTY) / px); dd = Math.max(0, dd - sold * px / (1 + E.AAVE_LIQ_PENALTY)); qq -= sold; if (qq <= 1e-9) dd = 0; }
        return qq * px + others - dd;
    };
    const loss = f => (v0 - after(f)) / v0;
    if (loss(1 - 1e-9) < limit) return null;
    let lo = 0, hi = 1 - 1e-9;
    for (let i = 0; i < 100; i++) { const mid = (lo + hi) / 2; if (loss(mid) >= limit) hi = mid; else lo = mid; }
    return hi;
};

/* sideTests(state, src, settings) -> the two limit tests and the whole-pot line. All losses are fractions of the side's value today.
 * Crypto bad year: E.simulate as it is on the Lab's starting line ("if nothing changes"), 12 months, BTC on the "does badly" line
 *   (btcZ = -Z_BAND), no new money, the stablecoin haircut as an ordinary one-off cash event in month 1, the Crypto side only.
 * Crypto crash: the same, with BTC falling to a quarter of today's price over 3 months (a btcPath) and the bigger stablecoin haircut.
 * Real-World: each part's loss figure applied at once, weighted by value (closed form). */
E.sideTests = function (state, src, settings) {
    const P = E.portfolioClean(settings), sd = E.sides(state, src, settings), cs = E.cryptoState(state, sd), S = src || {};
    const start = sd.crypto.value, oc = sd.crypto.otherCrypto;
    const ocBad = P.otherCrypto.badPct === null ? 0 : P.otherCrypto.badPct / 100, ocCrash = P.otherCrypto.crashPct === null ? 0 : P.otherCrypto.crashPct / 100;
    const run = (path, months, haircut, ocLoss) => {
        const a = E.defaultAssumptions(S, cs, 'flat');
        Object.assign(a, { newMoneyInvest: 0, newMoneyLoan: 0, horizonMonths: months, yieldGuard: true, events: [{ month: 1, type: 'cash', amount: -haircut * cs.sleeves }] });
        if (path) a.btcPath = path; else a.btcZ = -E.Z_BAND;
        const sim = E.simulate(cs, a), end = sim.pot[months] - oc * ocLoss;
        return { end, loss: start > 0 ? (start - end) / start : null, liqMonth: sim.liqMonth, months, sim };
    };
    const path = [cs.btcPrice]; for (let m = 1; m <= E.BTC_CRASH.months; m++) path.push(cs.btcPrice * Math.pow(E.BTC_CRASH.to, m / E.BTC_CRASH.months));
    const bad = run(null, 12, E.STABLE_HAIRCUT.bad, ocBad), crash = run(path, E.BTC_CRASH.months, E.STABLE_HAIRCUT.crash, ocCrash);
    const limC = P.limits.cryptoBad / 100;
    // Real-World, closed form
    const rwLoss = key => { let V = 0, L = 0; sd.rw.parts.forEach(p => { V += p.value; L += p.value * num(p[key]); }); return { value: V, amount: L, loss: V > 0 ? L / V : null }; };
    const rwCrash = rwLoss('crash'), rwBad = rwLoss('bad'), limR = P.limits.rwCrash / 100, limRB = P.limits.rwBad / 100;
    const toInside = (r, lim) => (r.loss !== null && r.loss > lim && lim > 0) ? Math.max(0, r.amount / lim - r.value) : 0;   // safe money to add (no loss of its own) that brings the side inside the limit
    const whole = (c, r, key) => { const t = start + sd.rw.value; return t > 0 ? (t - (c + sd.rw.value - r.amount)) / t : null; };
    return {
        sides: sd,
        crypto: { start, limit: limC, bad, crash, over: bad.loss === null ? null : bad.loss - limC, fall: E.limitFall(cs, limC), state: cs },
        rw: { start: sd.rw.value, limitCrash: limR, limitBad: limRB, crash: rwCrash, bad: rwBad, overCrash: rwCrash.loss === null ? null : rwCrash.loss - limR,
              overBad: rwBad.loss === null ? null : rwBad.loss - limRB, safeToInside: toInside(rwCrash, limR) },
        whole: { bad: whole(bad.end, rwBad), crash: whole(crash.end, rwCrash) },
    };
};

/* riseOdds(rise, months, vol, growth) -> the chance that BTC touches a price `rise` ABOVE today's (e.g. 0.40 for +40%) at some point
 * within `months`. touchOdds gives 1 for any rise, so this is the same reflection formula with the sign reversed. */
E.riseOdds = function (rise, months, vol, growth) {
    const b = Math.log(1 + rise), t = months / 12, s = (vol === undefined || vol === null) ? E.BTC_VOL : vol;
    if (!(b > 0) || !(t > 0) || !(s > 0)) return b <= 0 ? 1 : 0;
    const mu = Math.log(1 + (growth || 0));
    const phi = x => { const z = Math.abs(x) / Math.SQRT2, k = 1 / (1 + 0.3275911 * z); const erf = 1 - (((((1.061405429 * k - 1.453152027) * k) + 1.421413741) * k - 0.284496736) * k + 0.254829592) * k * Math.exp(-z * z); return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf); };
    const sd = s * Math.sqrt(t);
    return Math.min(1, phi((-b + mu * t) / sd) + Math.exp(2 * mu * b / (s * s)) * phi((-b - mu * t) / sd));
};

/* ladderNext(state, settings, o) -> the BTC ladder, as rules to read (nothing is sold by the page).
 * Steps: the first price, then every `spacing`; each sells stepPct% of the BTC held on the start date (baseQty; today's holding until
 * that is frozen), never taking the holding below floorPct% of it. A step in the log (done or skipped) is not offered again (one-way).
 * o: { fx (dollars per euro), rwUsd (the Real-World side, dollars), cryptoOthers (stablecoins + other crypto of the Crypto side, dollars) }.
 * The three ways to use the sale money (computed at the step's price, today's BTC and today's loan):
 *   level: the same share of the loan is repaid as the share of the BTC sold, so the forced-close price does not move; the rest goes to Real-World
 *   loan:  everything repays the loan (up to the loan);   rw: nothing repays the loan, everything goes to Real-World. */
E.ladderNext = function (state, settings, o) {
    o = o || {};
    const P = E.portfolioClean(settings), L = P.ladder, fx = num(o.fx) || 1;
    const price = num(state.btcPrice), qty = num(state.btcQty), debt = num(state.aaveDebt), lt = state.aaveLT || E.AAVE_LIQ_THRESHOLD_DEFAULT;
    const baseQty = L.baseQty > 0 ? L.baseQty : qty, stepQty = baseQty * L.stepPct / 100, floorQty = baseQty * L.floorPct / 100;
    const nSteps = Math.max(0, Math.floor((1 - L.floorPct / 100) / (L.stepPct / 100) + 1e-9));
    const steps = []; for (let i = 0; i < nSteps; i++) steps.push({ n: i + 1, price: L.first + i * L.spacing });
    const logged = {}; L.log.forEach(e => { logged[e.price] = e; });
    const fcNow = (debt > 0 && qty > 0) ? debt / (lt * qty) : null;
    const res = { baseQty, stepQty, floorQty, nSteps, steps, firstPrice: L.first, lastPrice: nSteps ? steps[nSteps - 1].price : null, fcNow, next: null, variants: [], atFloor: qty <= floorQty + 1e-9, allDone: false, rule: L.proceeds };
    const next = res.atFloor ? null : steps.find(x => !logged[x.price]);
    res.allDone = !res.atFloor && !next;
    if (!next) return res;
    const sellQty = Math.max(0, Math.min(stepQty, qty - floorQty)), gross = sellQty * next.price;
    res.next = { n: next.n, price: next.price, reached: price >= next.price, toGo: price > 0 ? next.price / price - 1 : null, toGoUsd: next.price - price, sellQty, gross, grossEur: gross / fx };
    const potAt = (o.cryptoOthers !== undefined && o.rwUsd !== undefined) ? qty * next.price + num(o.cryptoOthers) - debt + num(o.rwUsd) : null;
    const variant = (key, label, toLoan) => {
        const toRw = gross - toLoan, q2 = qty - sellQty, d2 = debt - toLoan;
        return { key, label, toLoanUsd: toLoan, toRwUsd: toRw, toRwEur: toRw / fx, fcAfter: (d2 > 0 && q2 > 0) ? d2 / (lt * q2) : null, debtAfter: d2,
                 shareNow: potAt > 0 ? num(o.rwUsd) / potAt : null, shareAfter: potAt > 0 ? (num(o.rwUsd) + toRw) / potAt : null };
    };
    res.variants = [variant('level', 'Keep the forced-close price', qty > 0 ? Math.min(debt, debt * sellQty / qty) : 0), variant('loan', 'Loan first', Math.min(debt, gross)), variant('rw', 'All to Real-World', 0)];
    return res;
};

/* stressTest(state, src, settings) -> the whole pot in a bad year and in a harsh crash (deterministic): the two side tests added together, in dollars,
 * euros and percent of the pot today. Built on E.sideTests (the Crypto side by E.simulate, the Real-World side closed form), so the figures agree with the Map.
 *   { fx, pot, potEur, bad: {endUsd, lossUsd, lossEur, lossPct, endEur}, crash: {same}, crypto: {badLoss, crashLoss}, rw: {badLoss, crashLoss}, tests } */
E.stressTest = function (state, src, settings) {
    const T = E.sideTests(state, src, settings), fx = num(T.sides.fx) || 1, cs = T.crypto.start, rs = T.rw.start, pot = cs + rs;
    const one = (cEnd, rLossAmt) => { const end = cEnd + rs - rLossAmt, loss = pot - end; return { endUsd: end, endEur: end / fx, lossUsd: loss, lossEur: loss / fx, lossPct: pot > 0 ? loss / pot : null }; };
    return { fx, pot, potEur: pot / fx, bad: one(T.crypto.bad.end, T.rw.bad.amount), crash: one(T.crypto.crash.end, T.rw.crash.amount),
             crypto: { badLoss: T.crypto.bad.loss, crashLoss: T.crypto.crash.loss }, rw: { badLoss: T.rw.bad.loss, crashLoss: T.rw.crash.loss }, tests: T };
};

/* projectionSplit({A, T0, RW0, I, goal, months}) -> how the projection divides one month's amount A (all in: the loan repayment is inside it):
 * the Real-World side gets clamp((goal x (T0 + months x A) - RW0) / months, 0, A - I) a month, everything else goes to the loan. T0 = the whole pot today,
 * RW0 = the Real-World side today, I = this month's loan interest (the loan's first claim). All in one currency. This is the average the rule gives with BTC
 * flat, not the monthly note (real notes follow prices and the safety triggers). Defaults: goal 0.25, months 24. */
E.projectionSplit = function (o) {
    o = o || {};
    const A = Math.max(0, num(o.A)), I = Math.max(0, num(o.I)), goal = o.goal === undefined || o.goal === null ? 0.25 : num(o.goal), n = num(o.months) > 0 ? num(o.months) : 24;
    // claim (optional): the first claim when it is not the interest, e.g. the planned repayment; rest 'stable': what is left after Real-World goes to stablecoin positions instead of the loan
    const claim = (o.claim === undefined || o.claim === null) ? I : Math.min(A, Math.max(0, num(o.claim)));
    const want = (goal * (num(o.T0) + n * A) - num(o.RW0)) / n, rw = Math.max(0, Math.min(want, A - claim));
    const stable = o.rest === 'stable' ? Math.max(0, A - claim - rw) : 0;
    return { rw, loan: A - rw - stable, stable, want, interest: Math.min(I, A), claim };
};

/* ---- The Portfolio Map, stage 3: the monthly note (design sections 4, 10 and 11) ------------------------------------------------
 * Pure helpers again: nothing here touches simulate, the network or the page. Amounts are EUROS unless the name says Usd (the amount
 * the owner types is in euros); BTC prices are dollars.
 *   E.cryptoRates   the two rates the 'auto' rule compares (stablecoin yield after the yield guard and tax, and the loan's rate)
 *   E.split         one month's money, divided (design 11.2, 11.3, 11.9): the loan's first claim, the safety lines, the Real-World slice, the rest
 *   E.allocate      the Real-World slice placed WITHIN the Real-World side (design section 4)
 *   E.splitFrom     E.split built from the page's own objects (sides, tests, rates, the saved log)
 *   E.putIn, E.logEntry, E.skipEntry, E.splitSkip, E.noteMonth, E.monthKey   the log of money put in
 * Informational tooling, not financial advice: the words never tell the owner to do anything. */
E.SAFE_YIELD = { low: 0.02, high: 0.0275 };   // safe money, estimated (the same figures as E.PART_KINDS.safe)

// The yield guard as a function of one rate (fractions): a rate above the guard's threshold counts at its long-run value (the rule E.simulate applies to a pool).
E.guardedYield = function (apr) { const G = E.YIELD_GUARD; return apr > G.threshold + 1e-9 ? Math.min(apr, G.then) : apr; };

/* cryptoRates(o) -> the comparison behind 'auto'. o: { rows [{amount, aprPct}] (the EARNING rows of the saved yield list), source ('list' | 'typed'),
 *   stale (list older than 24 hours), rate (the loan's borrow rate, a fraction), rateLive (read live), tax ({enabled, yield} as E.taxFrom), margin (fraction, default 0) }.
 * y = value-weighted average of the guarded rates; yNet = after the Lab's own yield tax when its switch is on.
 * The comparison is only made when the list is a fresh saved list and the loan rate was read live (compared); otherwise why says what is missing.
 * dest = 'stable' only when yNet is strictly above rate + margin; equal rates, or rates that cannot be compared, give 'loan'. */
E.cryptoRates = function (o) {
    o = o || {};
    let w = 0, s = 0, n = 0;
    (Array.isArray(o.rows) ? o.rows : []).forEach(r => { const a = num(r && r.amount); if (!(a > 0)) return; w += a; s += a * E.guardedYield(num(r.aprPct) / 100); n++; });
    const y = w > 0 ? s / w : null, taxOn = !!(o.tax && o.tax.enabled), taxRate = taxOn ? Math.max(0, num(o.tax.yield)) : 0;
    const yNet = y === null ? null : y * (1 - taxRate), r = num(o.rate) > 0 ? num(o.rate) : null, margin = num(o.margin);
    let why = null;
    if (o.source !== 'list') why = 'typed'; else if (o.stale) why = 'stale'; else if (!o.rateLive || r === null) why = 'noLiveRate'; else if (y === null) why = 'noEarning';
    const compared = why === null;
    return { y, yNet, r, margin, taxOn, taxRate, rows: n, compared, why, dest: (compared && yNet > r + margin + 1e-12) ? 'stable' : 'loan' };
};

const eurTxt = v => '€' + Math.round(Math.abs(num(v))).toLocaleString('en-US');                           // a whole amount: €870
const aboutEur = v => { const a = Math.abs(num(v)); return '€' + (a >= 1000 ? Math.round(a / 100) * 100 : a >= 100 ? Math.round(a / 10) * 10 : Math.round(a)).toLocaleString('en-US'); };
const fineEur = v => '€' + (Math.abs(num(v)) >= 100 ? Math.round(Math.abs(num(v)) / 10) * 10 : Math.round(Math.abs(num(v)))).toLocaleString('en-US');   // to the nearest 10: €1,840
const aboutUsd = v => '$' + (Math.abs(num(v)) >= 1000 ? Math.round(Math.abs(num(v)) / 100) * 100 : Math.round(Math.abs(num(v)) / 10) * 10).toLocaleString('en-US');
const pctTxt = f => String(+(num(f) * 100).toFixed(2)) + '%';
const c2 = v => Math.round(num(v) * 100) / 100;
const r10 = v => Math.round(num(v) / 10) * 10;
const clampN = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* The calendar month of the clock: December 2026 is month 1 (the month in which the money is put in), up to the clock's length. The key is 'YYYY-MM'. */
E.noteMonth = function (startDate, nowMs) {
    const a = new Date(String(startDate) + 'T00:00:00Z'), b = new Date(nowMs === undefined || nowMs === null ? Date.now() : nowMs);
    if (isNaN(a.getTime()) || isNaN(b.getTime())) return 1;
    return Math.max(1, (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()) + 1);
};
E.monthKey = function (nowMs) { const d = new Date(nowMs === undefined || nowMs === null ? Date.now() : nowMs); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); };

/* putIn(settings) -> the money put in on each side, at cost, in euros: the frozen start values plus every logged month. Ladder sales and price moves are not in it
 * (the ladder log is a different list, and only the monthly log is read). frozen = false until the start values are frozen. */
E.putIn = function (settings) {
    const P = E.portfolioClean(settings), sc = P.startControlled, frozen = sc.rw !== null && sc.crypto !== null;
    let rwIn = 0, crIn = 0, total = 0, count = 0;
    P.monthlyLog.forEach(e => { if (!e || e.status === 'undone') return; const a = num(e.typedEur !== undefined ? e.typedEur : e.amountEur); rwIn += num(e.rwEur); crIn += num(e.cryptoEur); total += a; count++; });
    return { frozen, rwc: frozen ? sc.rw + rwIn : null, crc: frozen ? sc.crypto + crIn : null, rwIn, crIn, total, count };
};

/* splitSkip(inp) -> what a skipped month does: nothing is repaid, so one month's interest is added to the debt. inp is the same as E.split's. */
E.splitSkip = function (inp) {
    inp = inp || {};
    const P = E.portfolioClean(inp.settings), fx = num(inp.fx) > 0 ? num(inp.fx) : 1, debtUsd = Math.max(0, num(inp.debtUsd)), qty = num(inp.qty), lt = num(inp.lt) > 0 ? num(inp.lt) : E.AAVE_LIQ_THRESHOLD_DEFAULT, price = num(inp.price);
    const noLoan = !(debtUsd > 0) || !(qty > 0), interestUsd = noLoan ? 0 : debtUsd * num(inp.borrowRate) / 12, F = noLoan ? null : debtUsd / (lt * qty), F2 = noLoan ? null : (debtUsd + interestUsd) / (lt * qty);
    const goal = P.target.rwShare / 100, s0 = inp.s0 === undefined || inp.s0 === null ? 0 : num(inp.s0), m = Math.max(1, Math.round(num(inp.month) || 1));
    const w = P.linePace === 'sooner' ? goal : E.waypoint(m, { start: s0, goal, months: P.target.months });
    const behind = Math.max(0, w * (num(inp.rwc) + num(inp.crc)) - num(inp.rwc));
    return { noLoan, interestEur: interestUsd / fx, interestUsd, fcAfter: F2, fcUpUsd: noLoan ? 0 : F2 - F, distAfter: (noLoan || !(price > 0)) ? null : 1 - F2 / price, behindEur: behind };
};
E.skipText = function (month, sk) {
    const name = String(month || 'last month');
    return 'No amount for ' + name + '.' + (sk.noLoan ? '' : ' Nothing was repaid, so about ' + aboutEur(sk.interestEur) + ' of interest was added to the debt: forced-close price about ' + aboutUsd(sk.fcUpUsd) + ' higher.') +
        (sk.behindEur > 0.5 ? ' Real-World is now ' + aboutEur(sk.behindEur) + ' behind the line; next month’s note includes it.' : '');
};

/* split(inp) -> one month's money divided (design 11.2 / 11.3, with the owner's choices of 11.9).
 * inp: { A (euros typed), month (1 = the first month of the clock), fx (dollars per euro), settings (the saved portfolio block, cleaned here),
 *        price (BTC, the latest daily close), debtUsd, qty (BTC behind the loan), lt (liquidation threshold), borrowRate (a fraction), planUsd (the loan plan's dollars a month),
 *        rwc, crc (money put in, euros), rwv, crv (the sides at today's prices, euros), s0 (the Real-World share on the start date, a fraction),
 *        overLimit (the Crypto bad-year test is over its limit), rates (an E.cryptoRates result; absent: not comparable) }
 * Returns { ok:false, refused } outside the bounds, else { ok, A, month, lines[], reasons[], info[], flags, after, log, ... }.
 * lines: [{ dest: 'rw' | 'stable' | 'loan', eur, usd, text, why }] that add up to A to the cent. */
E.split = function (inp) {
    inp = inp || {};
    const P = E.portfolioClean(inp.settings), fx = num(inp.fx) > 0 ? num(inp.fx) : 1, min = P.money.minAct, Araw = typeof inp.A === 'number' ? inp.A : Number(inp.A);
    const bounds = { min: P.money.min, max: P.money.max };
    if (!isFinite(Araw) || inp.A === null || inp.A === '') return { ok: false, refused: 'invalid', bounds };
    const A = c2(Araw);
    if (A < bounds.min - 1e-9) return { ok: false, refused: 'low', A, bounds };
    if (A > bounds.max + 1e-9) return { ok: false, refused: 'high', A, bounds };
    const debtUsd = Math.max(0, num(inp.debtUsd)), qty = num(inp.qty), lt = num(inp.lt) > 0 ? num(inp.lt) : E.AAVE_LIQ_THRESHOLD_DEFAULT, price = num(inp.price);
    const noLoan = !(debtUsd > 0) || !(qty > 0), rate = num(inp.borrowRate);
    const I = noLoan ? 0 : debtUsd * rate / 12 / fx, R = noLoan ? 0 : Math.max(0, num(inp.planUsd)) / fx;
    const F = noLoan ? null : debtUsd / (lt * qty), d = (noLoan || !(price > 0)) ? null : 1 - F / price;
    const sf = P.safety, k = P.nudge, mode = ['loan', 'stable', 'auto'].includes(P.cryptoMoneyTo) ? P.cryptoMoneyTo : 'auto', pace = P.linePace === 'sooner' ? 'sooner' : 'path';
    const m = Math.max(1, Math.round(num(inp.month) || 1)), goal = P.target.rwShare / 100, s0 = inp.s0 === undefined || inp.s0 === null ? 0 : num(inp.s0);
    const w = pace === 'sooner' ? goal : E.waypoint(m, { start: s0, goal, months: P.target.months });
    const rwc = num(inp.rwc), crc = num(inp.crc), rwv = num(inp.rwv), crv = num(inp.crv), rates = inp.rates && typeof inp.rates === 'object' ? inp.rates : { compared: false, why: 'noLiveRate', dest: 'loan', y: null, yNet: null, r: null };
    const gc = w * (rwc + crc + A) - rwc, gm = w * (rwv + crv + A) - rwv;
    const safety = d === null ? 'none' : d < sf.red ? 'red' : d < sf.amber ? 'amber' : 'none';
    // the destination of the Crypto-side piece, decided before the first claim (design 11.9)
    let dest, destWhy;
    if (noLoan) { dest = 'stable'; destWhy = 'noLoan'; }
    else if (mode === 'stable') { dest = 'stable'; destWhy = 'fixed'; }
    else if (mode === 'loan') { dest = inp.overLimit === false ? 'stable' : 'loan'; destWhy = dest === 'loan' ? 'overLimit' : 'insideLimit'; }
    else { dest = rates.dest === 'stable' ? 'stable' : 'loan'; destWhy = rates.compared ? 'rates' : 'notCompared'; }
    const run = dst => {
        const claim = noLoan ? 0 : dst === 'loan' ? I : R, Rp = Math.min(claim, A), Ap = A - Rp;
        const L = noLoan ? 0 : safety === 'red' ? Ap : safety === 'amber' ? Math.min(Ap, r10(sf.amberShare * Ap)) : 0, S = Ap - L;
        const nudge = clampN(gm - gc, -k * S, k * S);
        let x = r10(clampN(gc + nudge, 0, S)); if (x > S) x = Math.floor(S / 10) * 10; if (x < min) x = 0;
        return { claim, Rp, short: claim - Rp, Ap, L, S, nudge, x, c: S - x };
    };
    let r = run(dest), joined = false;
    if (dest === 'stable' && !noLoan && r.c < min) { dest = 'loan'; joined = destWhy === 'rates' || destWhy === 'fixed' || destWhy === 'insideLimit'; r = run('loan'); }
    const x = c2(r.x), stableEur = dest === 'stable' ? c2(r.c) : 0, loanEur = c2(A - x - stableEur), cLoan = dest === 'loan' ? r.c : 0;
    // after: the debt, the forced-close price and the two splits
    const debtAfter = noLoan ? 0 : Math.max(0, debtUsd + I * fx - loanEur * fx), FA = noLoan ? null : debtAfter / (lt * qty), dA = (noLoan || !(price > 0)) ? null : 1 - FA / price;
    const tot = rwc + crc + A, totV = rwv + crv + A;
    const after = { fc: FA, fcBefore: F, fcChangeUsd: noLoan ? 0 : FA - F, d: dA, dBefore: d, debtUsd: debtAfter, debtChangeUsd: noLoan ? 0 : debtAfter - debtUsd,
        shareC: tot > 0 ? (rwc + x) / tot : null, shareCBefore: (rwc + crc) > 0 ? rwc / (rwc + crc) : null, shareV: totV > 0 ? (rwv + x) / totV : null, shareVBefore: (rwv + crv) > 0 ? rwv / (rwv + crv) : null,
        backToAmberEur: (noLoan || dA === null || dA >= sf.amber) ? 0 : Math.max(0, (debtAfter - (1 - sf.amber) * price * lt * qty) / fx) };
    const behind = gc - x;
    // ---- the words ----
    const lines = [], reasons = [], info = [], pct0 = f => Math.round(num(f) * 100) + '%';
    const Y = rates.y === null || rates.y === undefined ? null : +(rates.y * 100).toFixed(1), YN = rates.yNet === null || rates.yNet === undefined ? null : +(rates.yNet * 100).toFixed(1), RR = rates.r === null || rates.r === undefined ? null : +(rates.r * 100).toFixed(1);
    const growth = noLoan ? 0 : Math.max(0, I - loanEur);
    const small = r.S > 0.005 && r.S < min && x === 0;                       // the money left after the claims is under the minimum slice
    // Real-World line
    let rwLine = null;
    if (x > 0) {
        const planShown = r10(clampN(gc, 0, r.S)), adj = x - planShown, up = gm > gc, capped = Math.abs(gm - gc) > k * r.S + 1e-9;
        let text;
        if (gc >= r.S - 1e-9) text = eurTxt(x) + ' into Real-World (the line needed about ' + fineEur(gc) + ').';
        else if (adj > 0.5) text = eurTxt(x) + ' into Real-World: ' + eurTxt(planShown) + ' keeps the line, and ' + eurTxt(adj) + ' more because BTC’s rise left the split ' + Math.round((w - (after.shareVBefore === null ? w : after.shareVBefore)) * 100) + ' points under it' + (capped && up ? ' (' + (Math.abs(k - 0.2) < 1e-9 ? 'a fifth' : Math.round(k * 100) + '%') + ' of the money is the most one month adds)' : '') + '.';
        else if (adj < -0.5) text = eurTxt(x) + ' into Real-World: ' + eurTxt(planShown) + ' keeps the line, and ' + eurTxt(-adj) + ' less because BTC’s fall lifted the split above it.';
        else text = eurTxt(x) + ' into Real-World (keeps the line).';
        rwLine = { dest: 'rw', eur: x, usd: x * fx, text, why: 'the Real-World side follows the line to ' + pct0(goal) + ' (counted as money you put in)' };
    }
    // stablecoin line
    let stLine = null;
    if (stableEur > 0.005) {
        const text = eurTxt(stableEur) + ' into stablecoin positions';
        let why;
        if (mode === 'auto' && rates.compared) why = 'they earn about ' + Y + '% a year' + (rates.taxOn ? ' (after tax ' + YN + '%)' : '') + ', more than the loan’s ' + RR + '%. This compares two rates today; it is not a promise. The stablecoin rate can fall and a position can lose value (two similar products lost 3.5% and 12% in November 2025); the saving from repaying the loan is certain.';
        else if (noLoan) why = 'there is no loan, so the Crypto-side money goes to stablecoin positions.';
        else why = 'the Crypto side is inside its limit, so its money goes to stablecoin positions.';
        stLine = { dest: 'stable', eur: stableEur, usd: stableEur * fx, text: text + (mode === 'auto' && rates.compared ? ': ' + why : '.'), why };
    }
    // loan line
    let loanLine = null;
    if (loanEur > 0.005) {
        const claimTxt = r.Rp > 0.005 ? aboutEur(r.Rp) + ' ' + (dest === 'loan' ? 'interest' : 'planned repayment') : null;
        let text, why = '';
        const onlyLoan = x === 0 && stableEur === 0;
        const extraWhy = cLoan > 0.005 ? (destWhy === 'overLimit' ? 'the Crypto side is over its limit'
            : destWhy === 'rates' ? 'your stablecoin positions earn about ' + Y + '%' + (rates.taxOn ? ' (after tax ' + YN + '%)' : '') + ', not more than the loan’s ' + RR + '%'
            : destWhy === 'notCompared' ? 'rates could not be compared today, so the certain option is used'
            : joined ? 'the piece for stablecoin positions is under the ' + eurTxt(min) + ' minimum, so it joins the loan' : 'the rest of the Crypto-side money repays the loan') : '';
        if (r.short > 0.005 && !noLoan) {
            text = 'All ' + eurTxt(A) + ' to the loan, and it does not cover this month’s ' + (dest === 'loan' ? 'interest (about ' + aboutEur(I) + ')' : 'planned repayment (about ' + aboutEur(R) + ')') + '.' + (growth > 0.5 ? ' The debt grows by about ' + aboutEur(growth) + '; forced-close price about ' + aboutUsd(after.fcChangeUsd) + ' higher.' : '');
            why = 'the amount is smaller than the first claim';
        } else if (safety === 'red') {
            text = 'All ' + eurTxt(A) + ' to the loan' + (r.Rp > 0.005 ? ' (' + aboutEur(r.Rp) + ' of it ' + (dest === 'loan' ? 'interest' : 'planned repayment') + ')' : '') + '.';
            why = 'the forced-close price (' + aboutUsd(F) + ') is ' + pct0(d) + ' below BTC; the red line is ' + pct0(sf.red) + '. After: about ' + aboutUsd(FA) + ', ' + pct0(dA) + ' away.' + (after.backToAmberEur > 0.5 ? ' Back to ' + pct0(sf.amber) + ' needs about ' + aboutEur(after.backToAmberEur) + ' more.' : '');
        } else if (onlyLoan) {
            text = 'All ' + eurTxt(A) + ' to the loan.' + (claimTxt ? ' ' + (r.short <= 0.005 && dest === 'loan' && growth < 0.5 ? claimTxt.replace(' interest', '') + ' pays this month’s interest, so the debt does not grow' : claimTxt) + (small ? '; the ' + eurTxt(r.S) + ' left is under the ' + eurTxt(min) + ' minimum.' : '.') : '');
            if (safety === 'amber') text = 'All ' + eurTxt(A) + ' to the loan: ' + (claimTxt ? claimTxt + ', and ' : '') + eurTxt(r.L + cLoan) + ' because the forced-close price is ' + pct0(d) + ' away (under the ' + pct0(sf.amber) + ' amber line).';
            why = small && cLoan > 0.005 && destWhy !== 'notCompared' && destWhy !== 'rates' ? 'the loan’s interest comes first, and what is left is too small to place' : (extraWhy || 'the loan’s interest comes first');
        } else {
            const bits = [], claimShown = r.Rp >= 100 ? r10(r.Rp) : Math.round(r.Rp);   // the parts shown add up to the line: the extra is what is left of it
            if (claimTxt) bits.push(claimTxt);
            if (r.L > 0.005) bits.push(eurTxt(r.L) + ' because the forced-close price is ' + pct0(d) + ' away (under the ' + pct0(sf.amber) + ' amber line)');
            if (cLoan > 0.005) bits.push(eurTxt(Math.max(0, loanEur - claimShown - r.L)) + ' extra');
            text = eurTxt(loanEur) + ' to the loan' + (bits.length ? ': ' + bits.join(bits.length > 2 ? ', ' : ' and ') + '.' : '.');
            if (bits.length === 1 && claimTxt) text = eurTxt(loanEur) + ' to the loan: ' + (dest === 'loan' ? 'this month’s interest.' : 'your planned repayment.');
            why = extraWhy;
        }
        loanLine = { dest: 'loan', eur: loanEur, usd: loanEur * fx, text, why, parts: { claim: c2(r.Rp), safety: c2(r.L), extra: c2(cLoan) } };
    }
    const first = (safety !== 'none' || (r.short > 0.005 && !noLoan)) ? [loanLine, rwLine, stLine] : [rwLine, stLine, loanLine];
    first.forEach(l => { if (l) lines.push(l); });
    lines.forEach(l => { reasons.push(l.text + (l.why && l.dest !== 'stable' ? ' Why: ' + l.why + (/[.!?]$/.test(l.why) ? '' : '.') : '')); });
    // Real-World waits / ahead
    if (x === 0) {
        if (gc > 0.5) reasons.push('Real-World waits: ' + fineEur(gc) + ' behind the line' + (small && safety === 'none' ? '; at ' + eurTxt(A) + ' a month it cannot move' : '') + '. Next month’s note includes it.');
        else if (gc < -0.5) reasons.push('Nothing to Real-World: you are ' + fineEur(-gc) + ' ahead of the line.');
        else reasons.push('Nothing to Real-World this month: it is on the line.');
    }
    if (safety !== 'none') reasons.push('Nothing is proposed for sale.');
    // information lines
    if (!noLoan && loanEur * fx < num(inp.planUsd) - 10) info.push('Your planned loan payment of about ' + aboutUsd(num(inp.planUsd)) + ' is about ' + aboutUsd(loanEur * fx) + ' this month.');
    if (!noLoan && pace === 'path' && rates.r !== null && rates.r !== undefined && rates.r > E.SAFE_YIELD.high) info.push('A faster move to Real-World would put money into parts that earn less than the loan costs (safe money about ' + pctTxt(E.SAFE_YIELD.low) + ' to ' + pctTxt(E.SAFE_YIELD.high) + ', loan ' + RR + '%), so the line is followed.');
    if (mode === 'auto' && !noLoan && !rates.compared && cLoan > 0.005) info.push('Rates could not be compared today' + (rates.why === 'stale' ? ' (the saved yield list is older than a day)' : rates.why === 'typed' ? ' (the stablecoin rates are typed, not live)' : rates.why === 'noEarning' ? ' (no earning positions on the list)' : ' (the loan rate was not read live)') + ', so the certain option is used.');
    if (mode === 'auto' && rates.compared && Y !== null) info.push('The two rates today: stablecoin positions about ' + Y + '%' + (rates.taxOn ? ' (after tax ' + YN + '%)' : '') + ', the loan ' + RR + '%.');
    if (x > 0 && gm - gc > k * r.S + 1e-9 && P.ladder && P.ladder.first > 0) info.push('The ladder, from ' + '$' + Math.round(P.ladder.first).toLocaleString('en-US') + ', does the big correction.');
    return { ok: true, A, month: m, mode, pace, dest, destWhy, joined, safety, noLoan, interest: I, claim: r.claim, claimPaid: r.Rp, shortfall: r.short, growthEur: growth, planEur: R, distance: d, fc: F,
        left: r.Ap, safetyEur: r.L, rest: r.S, line: w, planAmount: gc, priceAmount: gm, nudge: r.nudge, behind, rwEur: x, stableEur, loanEur, extraLoanEur: c2(cLoan), rates, lines, reasons, info, after,
        log: { rwc: rwc + x, crc: crc + (A - x), rwEur: x, cryptoEur: c2(A - x), typedEur: A } };
};

/* The log entry for a month marked "done" (what was typed, the lines as proposed, the date) and for a skipped one. */
E.logEntry = function (res, o) {
    o = o || {};
    return { month: o.month || E.monthKey(o.nowMs), status: 'done', typedEur: res.A, rwEur: res.rwEur, cryptoEur: res.log.cryptoEur, loanEur: res.loanEur, stableEur: res.stableEur,
        lines: res.lines.map(l => ({ dest: l.dest, eur: l.eur, text: l.text })), fcAfterUsd: res.after.fc === null ? null : Math.round(res.after.fc), at: o.at || new Date(o.nowMs === undefined ? Date.now() : o.nowMs).toISOString() };
};
E.skipEntry = function (sk, o) {
    o = o || {};
    return { month: o.month || E.monthKey(o.nowMs), status: 'skipped', typedEur: 0, rwEur: 0, cryptoEur: 0, loanEur: 0, stableEur: 0, lines: [], interestEur: c2(sk.interestEur), fcUpUsd: Math.round(sk.fcUpUsd), behindEur: Math.round(sk.behindEur),
        noLoan: !!sk.noLoan, at: o.at || new Date(o.nowMs === undefined ? Date.now() : o.nowMs).toISOString() };
};

/* allocate(o) -> the Real-World money placed WITHIN the Real-World side (design section 4; the amount is the slice E.split returns).
 * o: { money (euros), parts [{kind, value (euros), bad, crash (fractions)}], settings, fx }.
 * 1 under the minimum slice (default 100): carried over, "Nothing to place this month."
 * 2 test the side as it stands (crash and bad-year loss, weighted by value)
 * 3 over a limit: all of it to the part that qualifies (its own losses inside both limits) with the lowest crash loss; none qualifies: say so
 * 4 inside the limits: the gap of each part in the target mix = share x (side + money) - value; the biggest gap first; a slice under the minimum waits;
 *   a slice that would push the side over a limit is cut to what keeps it at the limit; the rest goes to safe money
 * Returns { ok, carried, lines [{kind, name, eur, usd, why, cost, fee, tax}], waiting [{kind, name, gap, text}], over, before, after, monthsToInside, partsAfter, message, text } */
E.allocate = function (o) {
    o = o || {};
    const P = E.portfolioClean(o.settings), fx = num(o.fx) > 0 ? num(o.fx) : 1, min = P.money.minAct, money = Math.max(0, c2(num(o.money)));
    const limC = P.limits.rwCrash / 100, limB = P.limits.rwBad / 100, K = E.PART_KINDS, EPS = 1e-9;
    const held = {};
    (Array.isArray(o.parts) ? o.parts : []).forEach(p => {
        const kind = K[p.kind] && K[p.kind].side === 'rw' ? p.kind : 'other', v = Math.max(0, num(p.value)), h = held[kind] || (held[kind] = { value: 0, crash: 0, bad: 0 });
        h.value += v; h.crash += v * num(p.crash); h.bad += v * num(p.bad);
    });
    const rate = (kind, key) => { const h = held[kind]; return h && h.value > 0 ? h[key] / h.value : num(K[kind][key]); };
    let V = 0, Lc = 0, Lb = 0; Object.keys(held).forEach(kd => { V += held[kd].value; Lc += held[kd].crash; Lb += held[kd].bad; });
    const lossOf = (v, lc, lb) => ({ crash: v > 0 ? lc / v : null, bad: v > 0 ? lb / v : null });
    const before = lossOf(V, Lc, Lb);
    const base = { ok: true, carried: 0, lines: [], waiting: [], over: false, before, after: before, monthsToInside: 0, message: '', text: '', placed: 0, partsAfter: null };
    const snap = add => { const m = {}; Object.keys(held).forEach(kd => { m[kd] = held[kd].value; }); Object.keys(add).forEach(kd => { m[kd] = (m[kd] || 0) + add[kd]; }); return Object.keys(m).map(kd => ({ kind: kd, value: m[kd], bad: rate(kd, 'bad'), crash: rate(kd, 'crash') })); };
    if (money < min - 1e-9) return Object.assign(base, { carried: money, message: 'Nothing to place this month.', text: 'Nothing to place this month.' + (money > 0 ? ' ' + eurTxt(money) + ' carries over.' : ''), partsAfter: snap({}) });
    const named = kind => K[kind].name;
    const mk = (kind, eur, why) => ({ kind, name: named(kind), eur: c2(eur), usd: eur * fx, why, cost: K[kind].expected, fee: 'No entry fee recorded.', tax: 'Putting money in is not taxed. Leaving: ' + K[kind].exit });
    const afterOf = add => { let v = V, lc = Lc, lb = Lb; Object.keys(add).forEach(kd => { v += add[kd]; lc += add[kd] * rate(kd, 'crash'); lb += add[kd] * rate(kd, 'bad'); }); return Object.assign(lossOf(v, lc, lb), { value: v, lc, lb }); };
    const over = V > 0 && ((before.crash > limC + EPS) || (before.bad > limB + EPS));
    const cands = ['safe', 'gold', 'shares', 'commodities', 'realestate'];
    if (over) {
        const q = cands.filter(kd => rate(kd, 'crash') <= limC + EPS && rate(kd, 'bad') <= limB + EPS).sort((a, b) => (rate(a, 'crash') - rate(b, 'crash')) || (rate(a, 'bad') - rate(b, 'bad')) || (cands.indexOf(a) - cands.indexOf(b)));
        if (!q.length) return Object.assign(base, { over: true, carried: money, message: 'No part on your list is inside the limit: add a safe-money part.', text: 'No part on your list is inside the limit: add a safe-money part.', partsAfter: snap({}) });
        const kind = q[0], add = {}; add[kind] = money;
        const aft = afterOf(add), which = before.crash > limC + EPS ? 'crash' : 'bad', lim = which === 'crash' ? limC : limB;
        let months = 0;
        const needC = aft.lc / limC - aft.value, needB = aft.lb / limB - aft.value;
        const need = Math.max(limC > 0 ? needC : 0, limB > 0 ? needB : 0);
        if (need > 1e-6) months = Math.ceil(need / money - 1e-9);
        const why = 'the side is over its ' + (which === 'crash' ? 'crash' : 'bad-year') + ' limit (' + pct0n(before[which]) + ' against ' + pct0n(lim) + '), and ' + named(kind).toLowerCase() + ' lowers it fastest';
        const line = mk(kind, money, why);
        const text = eurTxt(money) + ' into Real-World ' + named(kind).toLowerCase() + '. Why: ' + why + '. After: ' + (which === 'crash' ? 'crash test ' : 'bad-year test ') + (+(aft[which] * 100).toFixed(1)) + '%.' + (months > 0 ? ' At this pace it is inside in about ' + months + (months === 1 ? ' month.' : ' months.') : ' That brings it inside.');
        return Object.assign(base, { over: true, lines: [line], placed: money, after: { crash: aft.crash, bad: aft.bad }, monthsToInside: months, partsAfter: snap(add), text, message: text });
    }
    // inside the limits: fill the gaps in the target mix
    const mix = { shares: num(P.mix.shares), gold: num(P.mix.gold), safe: num(P.mix.safe) }, ms = mix.shares + mix.gold + mix.safe;
    const share = kd => ms > 0 ? (mix[kd] || 0) / ms : 0;
    const gaps = ['shares', 'gold', 'safe'].filter(kd => share(kd) > 0).map(kd => ({ kind: kd, gap: share(kd) * (V + money) - (held[kd] ? held[kd].value : 0) })).sort((a, b) => b.gap - a.gap);
    const add = {}, lines = [], waiting = [];
    let left = money, lc = Lc, lb = Lb;
    gaps.forEach((g, i) => {
        if (g.gap <= 0) return;
        if (g.gap < min - EPS) { waiting.push({ kind: g.kind, name: named(g.kind), gap: g.gap, text: named(g.kind) + ' is ' + eurTxt(g.gap) + ' below its target: too small to act on, so it waits.' }); return; }
        if (left < min - EPS) return;
        let want = Math.min(g.gap, left);
        const cr = rate(g.kind, 'crash'), br = rate(g.kind, 'bad');
        let cap = Infinity;
        if (cr > 0) cap = Math.min(cap, (limC * (V + money) - lc) / cr);
        if (br > 0) cap = Math.min(cap, (limB * (V + money) - lb) / br);
        if (cap < want - 1e-9) { want = Math.max(0, cap); if (want < min - EPS) { waiting.push({ kind: g.kind, name: named(g.kind), gap: g.gap, text: named(g.kind) + ' is ' + eurTxt(g.gap) + ' below its target, but more of it would push the side over a limit, so it waits.' }); return; } }
        let slice = want >= left - 1e-9 ? left : Math.floor(want / 10) * 10; slice = Math.min(slice, left);
        if (slice < min - EPS) return;
        add[g.kind] = (add[g.kind] || 0) + slice; left -= slice; lc += slice * cr; lb += slice * br;
        lines.push(mk(g.kind, slice, i === 0 ? 'largest gap to your target mix (about ' + aboutEur(g.gap) + ')' : 'next gap to your target mix (about ' + aboutEur(g.gap) + ')'));
    });
    if (left > 0.004) {
        add.safe = (add.safe || 0) + left;
        const ex = lines.find(l => l.kind === 'safe');
        if (ex) { ex.eur = c2(ex.eur + left); ex.usd = ex.eur * fx; } else lines.push(mk('safe', left, 'the rest goes to safe money'));
    }
    const aft = afterOf(add), insideBoth = aft.crash <= limC + EPS && aft.bad <= limB + EPS;
    const head = lines.map(l => eurTxt(l.eur) + ' into Real-World ' + l.name.toLowerCase() + ' (' + l.why + ')').join('; ');
    const text = head + '. After: crash ' + (+(aft.crash * 100).toFixed(1)) + '%, bad year ' + (+(aft.bad * 100).toFixed(1)) + '%, ' + (insideBoth ? 'both inside' : 'not both inside') + '.' + (waiting.length ? ' ' + waiting.map(w2 => w2.text).join(' ') : '');
    return Object.assign(base, { lines, waiting, placed: money, after: { crash: aft.crash, bad: aft.bad }, partsAfter: snap(add), text, message: text });
};
function pct0n(f) { return Math.round(num(f) * 100) + '%'; }

/* ratesFrom(state, src, lp, margin) -> E.cryptoRates on the page's own objects: the earning rows of the saved yield list, the loan's live borrow rate, the Lab's tax switch.
 * Adds rate (the rate used for the loan, live or the Lab's fallback) to the result. */
E.ratesFrom = function (state, src, lp, margin) {
    const rows = (Array.isArray(state.yieldRows) ? state.yieldRows : []).filter(r => r.group === 'earning' && !E.isGoldToken(r.token)).map(r => ({ amount: r.amount, aprPct: r.aprPct }));
    const yi = state.yieldInfo || {}, aave = src && src.aave, live = !!(aave && aave.borrowApr > 0), rate = live ? aave.borrowApr : E.defaultAssumptions(src, state, 'flat').borrowRate;
    return Object.assign(E.cryptoRates({ rows, source: yi.source, stale: !!yi.stale, rate, rateLive: live, tax: E.taxFrom(lp), margin }), { rate, rateLive: live });
};

/* splitInputs(state, src, settings, o) -> the figures E.split and E.splitSkip take (everything except the typed amount), built from the page's own objects.
 * o: { month (default: E.noteMonth from the settings' start date and o.nowMs), nowMs, lp (the Lab's plan settings, for the tax switch), sides, overLimit (skip the test run when the
 * page already has it), margin, preview (true: the money put in is today's, nothing frozen yet) }. The Real-World share on the start date and the money put in come from the saved settings once they are frozen; before that (or with o.preview) today's figures stand in. */
E.splitInputs = function (state, src, settings, o) {
    o = o || {};
    const P = E.portfolioClean(settings), sd = o.sides || E.sides(state, src, settings), fx = num(src && src.eurUsd) > 0 ? num(src.eurUsd) : 1, put = E.putIn(P);
    const rwv = sd.rw.value / fx, crv = sd.crypto.value / fx, frozen = put.frozen && !o.preview;
    const overLimit = o.overLimit !== undefined ? o.overLimit : (E.sideTests(state, src, settings).crypto.over > 0);
    const rates = E.ratesFrom(state, src, o.lp, o.margin), rate = rates.rate;
    const inp = { month: o.month !== undefined ? o.month : E.noteMonth(P.start.date, o.nowMs), fx, settings, price: num(state.btcPrice), debtUsd: num(state.aaveDebt), qty: num(state.btcQty), lt: state.aaveLT,
        borrowRate: rate, planUsd: E.newMoney(src && src.loanSim).loan, rwc: frozen ? put.rwc : rwv, crc: frozen ? put.crc : crv, rwv, crv, s0: (frozen && P.start.rwShare !== null) ? P.start.rwShare : sd.share,
        overLimit, rates };
    inp.frozen = frozen; inp.rwParts = sd.rw.parts.map(p => ({ kind: p.kind, value: p.value / fx, bad: p.bad, crash: p.crash }));
    return inp;
};
// splitFrom: E.split on the page's own objects (o as splitInputs, plus A, the typed amount). The Real-World slice is placed by E.allocate (res.place).
E.splitFrom = function (state, src, settings, o) {
    o = o || {};
    const inp = E.splitInputs(state, src, settings, o); inp.A = o.A;
    const res = E.split(inp);
    res.inp = inp; res.frozen = inp.frozen;
    if (res.ok) res.place = E.allocate({ money: res.rwEur, parts: inp.rwParts, settings, fx: inp.fx });
    return res;
};

root.ZhEngine = E;
if (typeof module !== 'undefined' && module.exports) module.exports = E;
})(typeof window !== 'undefined' ? window : globalThis);
