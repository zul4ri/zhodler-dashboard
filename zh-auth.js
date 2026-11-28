/* zh-auth.js - the ONE shared sign-in for every Zhodler page (dashboard, Scenario Lab, watched wallets, Atlas, running page).
 *
 * What it does
 *   - keeps the session in this browser (localStorage key "zh-session": access token, refresh token, expiry, a hard 30-day cap, e-mail),
 *     renews the access token shortly before it expires and after a 401, signs out, and remembers why you were signed out;
 *   - offers ZhAuth.rpc(name, args) to call a database function with the session, and ZhAuth.require() which every page awaits first;
 *   - shows the entry screen "Edge Runner" (logo, name; the e-mail and password fields appear when the logo is clicked or Enter/Space is pressed on it)
 *     on ANY page when nobody is signed in. After a successful sign-in the page you landed on carries on, no reload.
 *   While the session is being checked the page stays hidden (dark background only). Nothing private is in this file: the database address
 *   and the anon key below are the public ones that were already in every page.
 *
 * HOW TO PUT YOUR OWN LOGO IN (one step)
 *   Save your logo as   logo.svg   (or   logo.png )   in the same folder as index.html and publish it. If logo.svg exists it is used;
 *   otherwise logo.png; otherwise the drawn placeholder mark in this file (function placeholderLogo). Nothing else needs to change.
 *   Square or near-square artwork on a transparent background looks best (it is shown about 100-170 px wide, centred).
 */
(function () {
'use strict';
if (window.ZhAuth) return;

// ── Public connection details (same on every page; the anon key can do nothing without the owner's sign-in) ──────────────────
const SUPABASE_URL      = 'https://lvyyewyaatuiwawxjtmv.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx2eXlld3lhYXR1aXdhd3hqdG12Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM5NTcwNjQsImV4cCI6MjA5OTUzMzA2NH0._HoBCWSOemshCeKSG-qbTv39fu23AnFGz3C_K__eg4A';

// The session lives in localStorage so it survives closing the tab/browser: access_token (short-lived, ~1h), refresh_token (renews it
// silently), expires_at (ms) and a hard 30-day signed_in_until cap that a refresh never extends. Same shape and key as always.
const SESSION_KEY  = 'zh-session';
const SESSION_DAYS = 30;
const MSG_KEY      = 'zh-gate-msg';                 // sessionStorage: why the entry screen came back
const LEGACY_KEYS  = ['zh-ea-token', 'zh-ea-email']; // old per-tab session (sessionStorage), obsolete
const NAME         = 'Edge Runner';
const doc = document, root = doc.documentElement;

// ── Session handling ──────────────────────────────────────────────────────────────────────────────────────────────────────────
function loadSession() {
    try {
        const ss = JSON.parse(localStorage.getItem(SESSION_KEY));
        if (ss && ss.access_token && ss.refresh_token && ss.signed_in_until > Date.now()) return ss;
    } catch (e) {}
    return null;
}
function saveSession(ss) { localStorage.setItem(SESSION_KEY, JSON.stringify(ss)); }
function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
    LEGACY_KEYS.forEach(k => { try { sessionStorage.removeItem(k); } catch (e) {} });
}
// An error that means "the page is about to reload to the entry screen": pages should not show their own error for it.
function ended(msg) { const e = new Error(msg); e.zhEnded = true; return e; }
// Session ended (expired / refused): wipe it and reload so no data stays in memory; the entry screen comes back with an explanation.
function expire(msg) {
    clearSession();
    try { sessionStorage.setItem(MSG_KEY, msg || 'Please sign in again.'); } catch (e) {}
    location.reload();
}
function signOut() { clearSession(); location.reload(); }
// Turn a token response into a stored session. `keepUntil` carries the original 30-day cap across refreshes.
function sessionFromTokenResponse(data, email, keepUntil) {
    const expiresAt = data.expires_at ? data.expires_at * 1000 : Date.now() + (data.expires_in || 3600) * 1000;
    return {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: expiresAt,
        signed_in_until: keepUntil || (Date.now() + SESSION_DAYS * 86400000),
        email: (data.user && data.user.email) || email || '',
    };
}
let refreshing = null;
// Returns a valid access token, refreshing it first if it expires within ~60s. `staleToken`: pass the token that just got a 401 to force
// a refresh (unless another tab already replaced it). A transient network failure throws WITHOUT ending the session; the session ends
// only when the server refuses the refresh token or the 30-day cap has passed.
async function ensureFreshToken(staleToken) {
    const first = loadSession();
    if (!first) { expire('Your session has ended. Please sign in again.'); throw ended('Not signed in'); }
    const isFresh = ss => ss.expires_at - Date.now() > 60000 && ss.access_token !== staleToken;
    if (isFresh(first)) return first.access_token;
    if (refreshing) return refreshing;
    const run = async () => {
        const cur = loadSession();   // re-read: another tab may have refreshed meanwhile
        if (!cur) { expire('Your session has ended. Please sign in again.'); throw ended('Not signed in'); }
        if (isFresh(cur)) return cur.access_token;
        let resp;
        try {
            resp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
                method: 'POST',
                headers: { 'apikey': SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
                body: JSON.stringify({ refresh_token: cur.refresh_token }),
            });
        } catch (e) {
            throw new Error('Could not reach the server to renew your sign-in — check your connection.');
        }
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.access_token || !data.refresh_token) {
            if (resp.status >= 400 && resp.status < 500) {
                expire('Your session expired. Please sign in again.');
                throw ended('Session expired');
            }
            throw new Error('Could not renew your sign-in (server error) — try again.');
        }
        const next = sessionFromTokenResponse(data, cur.email, cur.signed_in_until);
        saveSession(next);
        return next.access_token;
    };
    refreshing = (async () => {
        try { return navigator.locks ? await navigator.locks.request('zh-token-refresh', run) : await run(); }
        finally { refreshing = null; }
    })();
    return refreshing;
}
// Signing out (or expiry) in one tab locks the others too.
window.addEventListener('storage', e => { if (e.key === SESSION_KEY && !e.newValue) location.reload(); });

// ── Authenticated database call ───────────────────────────────────────────────────────────────────────────────────────────────
// Every call goes out signed with the owner's access token (the database does not answer anonymous callers). A 401 triggers one
// forced refresh + retry; if that fails the entry screen comes back. A failed call throws an Error with .status (the HTTP status).
async function rpc(name, args) {
    const call = token => fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(args || {}),
    });
    let token = await ensureFreshToken();
    let resp = await call(token);
    if (resp.status === 401) {
        token = await ensureFreshToken(token);
        resp = await call(token);
        if (resp.status === 401) { expire('Your session expired. Please sign in again.'); throw ended('Session expired'); }
    }
    if (!resp.ok) {
        let detail = '';
        try { const j = await resp.json(); detail = j.message || j.error_description || j.msg || ''; } catch (e) {}
        const err = new Error(`${name} failed${detail ? ': ' + detail : ` (HTTP ${resp.status})`}`);
        err.status = resp.status;
        throw err;
    }
    const text = await resp.text();
    return text ? JSON.parse(text) : null;
}

// The sign-in call itself. Throws Error('Invalid credentials.') (with .invalid) when the server says no; a network failure throws as is.
async function signIn(email, password) {
    const resp = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: { 'apikey': SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.access_token || !data.refresh_token) {
        // No information beyond "invalid credentials": the server's reason (wrong password, unknown user, unconfirmed e-mail) is never shown.
        const err = new Error('Invalid credentials.'); err.invalid = true; throw err;
    }
    const ss = sessionFromTokenResponse(data, email);
    saveSession(ss);
    return ss;
}

// ── The entry screen ("Edge Runner") ──────────────────────────────────────────────────────────────────────────────────────────
// Fail closed: until a session is confirmed the page itself is hidden (and the plain dark background shows).
const CSS = `
html:not(.zh-unlocked){background:#0a0a0a !important;}
html:not(.zh-unlocked) body{display:none !important;}
#zhEntry{--bg:#0a0a0a;--line:#262626;--text:#fafafa;--text2:#a3a3a3;--accent:#ABFF1A;--red:#F71F8B;
  position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;overflow-y:auto;
  background:var(--bg);color:var(--text);padding:24px 16px;box-sizing:border-box;
  font-family:'Geist',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;-webkit-font-smoothing:antialiased;}
#zhEntry *,#zhEntry *::before,#zhEntry *::after{box-sizing:border-box;}
#zhEntry .zhe-wrap{width:100%;max-width:360px;margin:auto;display:flex;flex-direction:column;align-items:center;text-align:center;}
#zhEntry .zhe-logo{display:block;width:clamp(104px,26vmin,168px);height:clamp(104px,26vmin,168px);padding:0;margin:0;border:0;border-radius:24px;background:transparent;cursor:pointer;
  color:var(--accent);filter:drop-shadow(0 0 22px rgba(171,255,26,.16));transition:filter .25s ease,transform .25s ease;-webkit-tap-highlight-color:transparent;}
#zhEntry .zhe-logo:hover{filter:drop-shadow(0 0 30px rgba(171,255,26,.34));transform:scale(1.03);}
#zhEntry .zhe-logo:focus-visible{outline:2px solid var(--accent);outline-offset:8px;}
#zhEntry .zhe-logo svg,#zhEntry .zhe-logo img{display:block;width:100%;height:100%;object-fit:contain;}
#zhEntry h1{margin:22px 0 0;font-size:clamp(22px,4vmin,30px);font-weight:600;letter-spacing:.01em;line-height:1.2;color:var(--text);}
#zhEntry .zhe-note{margin:12px 0 0;max-width:340px;font-size:13px;line-height:1.5;color:var(--text2);}
#zhEntry .zhe-reveal{width:100%;display:grid;grid-template-rows:0fr;opacity:0;visibility:hidden;
  transition:grid-template-rows .35s ease,opacity .3s ease,visibility 0s linear .35s;}
#zhEntry .zhe-reveal.open{grid-template-rows:1fr;opacity:1;visibility:visible;transition-delay:0s;}
#zhEntry .zhe-inner{min-height:0;overflow:hidden;padding:4px;}
#zhEntry form{margin:22px 0 0;text-align:left;}
#zhEntry .zhe-intro{margin:0 0 16px;font-size:13px;line-height:1.5;color:var(--text2);text-align:center;}
#zhEntry .zhe-row{margin-bottom:14px;}
#zhEntry label{display:block;margin-bottom:6px;font-size:11px;font-weight:600;letter-spacing:.7px;text-transform:uppercase;color:var(--text2);}
#zhEntry input{display:block;width:100%;padding:10px 12px;background:transparent;border:1px solid var(--line);border-radius:6px;color:var(--text);font:inherit;font-size:16px;}
#zhEntry input:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--line);}
#zhEntry .zhe-err{min-height:18px;margin:0 0 4px;font-size:13px;line-height:1.4;color:var(--red);}
#zhEntry button.zhe-go{display:block;width:100%;margin-top:6px;padding:11px 18px;background:var(--accent);border:0;border-radius:6px;color:#000;cursor:pointer;font:inherit;font-size:14px;font-weight:700;}
#zhEntry button.zhe-go:hover{background:#bfff4d;}
#zhEntry button.zhe-go:focus-visible{outline:2px solid var(--text);outline-offset:2px;}
#zhEntry button.zhe-go:disabled{opacity:.6;cursor:default;}
@media (prefers-reduced-motion:reduce){#zhEntry *{transition:none !important;}}
`;
(function injectBaseStyle() {
    const st = doc.createElement('style'); st.id = 'zh-auth-css'; st.textContent = CSS;
    (doc.head || root).appendChild(st);
})();
function ensureFont() {
    if (doc.querySelector('link[href*="family=Geist"]')) return;   // the page already loads Geist
    const l = doc.createElement('link'); l.rel = 'stylesheet';
    l.href = 'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&display=swap';
    (doc.head || root).appendChild(l);
}

// The drawn placeholder: a lime "E" whose middle bar runs out through the edge of a rounded frame. Replace by saving logo.svg / logo.png.
function placeholderLogo() {
    return '<svg viewBox="0 0 100 100" fill="none" aria-hidden="true" focusable="false">'
        + '<path d="M86 36V26A16 16 0 0 0 70 10H22A16 16 0 0 0 6 26V74A16 16 0 0 0 22 90H70A16 16 0 0 0 86 74V64" stroke="currentColor" stroke-width="4" stroke-linecap="round" opacity=".55"/>'
        + '<path fill="currentColor" d="M26 26H60V34H34V46H94V54H34V66H60V74H26Z"/></svg>';
}
// Use the owner's own logo when the file exists next to the pages (logo.svg first, then logo.png); otherwise keep the placeholder.
function tryOwnLogo(holder) {
    const names = ['logo.svg', 'logo.png'];
    const next = i => {
        if (i >= names.length) return;
        const img = new Image();
        img.onload = () => { if (img.naturalWidth > 0 && holder.isConnected) { img.alt = ''; holder.textContent = ''; holder.appendChild(img); } else next(i + 1); };
        img.onerror = () => next(i + 1);
        img.src = names[i];
    };
    next(0);
}

let entryEl = null, origTitle = null;
let onSignedIn = null;
function showEntry(note) {
    if (!entryEl) {
        ensureFont();
        entryEl = doc.createElement('div');
        entryEl.id = 'zhEntry';
        entryEl.innerHTML =
            '<div class="zhe-wrap">'
          + '<button type="button" class="zhe-logo" id="zhLogo" aria-label="Sign in" title="Sign in" aria-expanded="false" aria-controls="zhReveal"></button>'
          + '<h1>' + NAME + '</h1>'
          + '<p class="zhe-note" id="zhEntryNote" role="status"></p>'
          + '<div class="zhe-reveal" id="zhReveal"><div class="zhe-inner">'
          + '<form id="zhEntryForm" method="post" autocomplete="on">'
          + '<p class="zhe-intro">Sign in with the owner account. You stay signed in on this device for up to 30 days.</p>'
          + '<div class="zhe-row"><label for="zhEmail">Email</label><input id="zhEmail" name="email" type="email" autocomplete="username" autocapitalize="off" spellcheck="false"></div>'
          + '<div class="zhe-row"><label for="zhPassword">Password</label><input id="zhPassword" name="password" type="password" autocomplete="current-password"></div>'
          + '<div class="zhe-err" id="zhLoginErr" role="alert"></div>'
          + '<button class="zhe-go" id="zhLoginBtn" type="submit">Sign In</button>'
          + '</form></div></div></div>';
        root.appendChild(entryEl);
        const logo = entryEl.querySelector('#zhLogo'), reveal = entryEl.querySelector('#zhReveal');
        const email = entryEl.querySelector('#zhEmail'), pass = entryEl.querySelector('#zhPassword');
        const err = entryEl.querySelector('#zhLoginErr'), btn = entryEl.querySelector('#zhLoginBtn');
        logo.innerHTML = placeholderLogo();
        tryOwnLogo(logo);
        reveal.inert = true;                       // not in the tab order and not readable until the logo is used
        const open = () => {
            if (reveal.classList.contains('open')) { email.focus(); return; }
            reveal.inert = false; reveal.classList.add('open'); logo.setAttribute('aria-expanded', 'true');
            email.focus({ preventScroll: true });
        };
        logo.addEventListener('click', open);
        email.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); pass.focus(); } });
        entryEl.querySelector('#zhEntryForm').addEventListener('submit', async e => {
            e.preventDefault();
            const em = email.value.trim(), pw = pass.value;
            err.textContent = '';
            if (!em || !pw) { err.textContent = 'Enter email and password.'; return; }
            btn.disabled = true; btn.textContent = 'Signing in…';
            try {
                await signIn(em, pw);
                unlock();
            } catch (ex) {
                err.textContent = ex && ex.invalid ? 'Invalid credentials.' : 'Sign-in failed — check your connection and try again.';
            } finally { btn.disabled = false; btn.textContent = 'Sign In'; }
        });
    }
    doc.title = NAME;
    entryEl.querySelector('#zhEntryNote').textContent = note || '';
}
function unlock() {
    if (entryEl) { entryEl.remove(); entryEl = null; }
    if (origTitle !== null) doc.title = origTitle;
    root.classList.add('zh-unlocked');
    if (onSignedIn) { const f = onSignedIn; onSignedIn = null; f(); }
}

// Every page awaits this first. It resolves when a valid session exists and the page may show itself and load its data: immediately
// for a stored session (after a silent renewal if the access token is stale), or after the owner signs in on the entry screen.
let required = null;
function requireSignIn() {
    if (required) return required;
    origTitle = doc.title;
    required = new Promise(resolve => {
        onSignedIn = resolve;
        LEGACY_KEYS.forEach(k => { try { sessionStorage.removeItem(k); } catch (e) {} });
        let note = '';
        try { note = sessionStorage.getItem(MSG_KEY) || ''; sessionStorage.removeItem(MSG_KEY); } catch (e) {}
        if (!loadSession()) { showEntry(note); return; }
        ensureFreshToken().then(unlock, e => {
            // Session already cleared + page reloading if it was refused; a plain network failure keeps the session but cannot be verified.
            if (!e.zhEnded) showEntry(e.message);
        });
    });
    return required;
}

window.ZhAuth = {
    version: 1,
    SUPABASE_URL, SUPABASE_ANON_KEY,
    require: requireSignIn,
    rpc, ensureFreshToken, signIn,
    loadSession, saveSession, clearSession, sessionFromTokenResponse,
    expire, signOut,
};
})();
