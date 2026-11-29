/* Scenario Lab: "Many possible futures" runs, off the page's main thread.
 * The page sends one message { state, a, plan, baseA, basePlan, seed, runs, chunk }; the worker answers with one message per
 * chunk of runs ({ type: 'chunk', res }) and a final { type: 'done' }. All the maths is in engine.js (E.mcChunk), so this
 * file does nothing but split the work and send the results back. The page runs the same chunks itself if Workers are missing. */
'use strict';
importScripts('engine.js?v=14');   // raise ?v= together with the one in lab.html and index.html
const E = self.ZhEngine;
self.onmessage = function (ev) {
    const m = ev.data;
    try {
        for (let from = 0; from < m.runs; from += m.chunk) {
            const n = Math.min(m.chunk, m.runs - from);
            const res = E.mcChunk(m.state, m.a, m.plan, m.baseA || null, m.basePlan || null, m.seed, from, n);
            const bufs = [res.pots.buffer, res.liq.buffer, res.reached.buffer, res.retPot.buffer, res.ahead.buffer];
            if (res.lad) bufs.push(res.lad.buffer);       // only present when the replayed case has a BTC ladder
            self.postMessage({ type: 'chunk', res }, bufs);
        }
        self.postMessage({ type: 'done' });
    } catch (e) {
        self.postMessage({ type: 'error', message: String(e && e.message || e) });
    }
};
