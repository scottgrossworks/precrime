// spend.js -- what each worker task costs (2026-12-10). Two numbers per task:
//   searches: web searches + page reads it made, counted by the server as they happen
//             (capped per task type by workerManifest maxSearches);
//   LLM spend: tokens from goose's own session store, where each worker is a session named
//             precrime-<TYPE>-<taskId> (claude workers have no such row). goose records no $
//             for most models, so $ = tokens x the model's price from OpenRouter's public
//             model list (fetched once; sends nothing about the user).
// The plan log prints both with each hunt's result, so the plan shows what it cost.
const path = require('path');
const fs = require('fs');

const _searches = new Map();

function countSearch(taskId) {
    const n = (_searches.get(taskId) || 0) + 1;
    _searches.set(taskId, n);
    return n;
}

function searchesOf(taskId) { return _searches.get(taskId) || 0; }
// EMAILS A TASK HAS SEEN (2026-12-11). Every address written out in a search result, page or
// record a worker task was shown. A drill saved kevinarouse@msn.com four seconds after an EMPTY
// search: no page it read had it. pipeline save refuses a client email that is not in here.
const _seen = new Map();
function emailsIn(text) {
    const t = String(text || '')
        .replace(/mailto:/gi, ' ')
        .replace(/%40|\\u0040|&#0*64;|&#x0*40;/gi, '@')
        .replace(/\s*[\[({]\s*at\s*[\])}]\s*/gi, '@')
        .replace(/\s*[\[({]\s*dot\s*[\])}]\s*/gi, '.');
    return (t.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map(e => e.toLowerCase());
}
// exclude = emails the worker itself typed into this call (a search FOR a guessed address
// echoes it back; that echo is not a sighting).
function noteSeen(taskId, text, exclude) {
    if (!taskId) return;
    const skip = new Set(exclude || []);
    const set = _seen.get(taskId) || new Set();
    for (const e of emailsIn(text)) if (!skip.has(e)) set.add(e);
    _seen.set(taskId, set);
}
function sawEmail(taskId, email) {
    const set = _seen.get(taskId);
    return !!(set && set.has(String(email || '').trim().toLowerCase()));
}
function forget(taskId) { _searches.delete(taskId); _seen.delete(taskId); }

const SESSIONS_DB = path.join(process.env.APPDATA || '', 'Block', 'goose', 'data', 'sessions', 'sessions.db');

// { tokens, cost } for one worker session, or null when it is not there.
function sessionSpend(type, taskId) {
    if (!fs.existsSync(SESSIONS_DB)) return null;
    let db;
    try {
        const { DatabaseSync } = require('node:sqlite');
        db = new DatabaseSync(SESSIONS_DB, { readOnly: true });
        const r = db.prepare('SELECT accumulated_input_tokens i, accumulated_output_tokens o, accumulated_total_tokens t, accumulated_cost c FROM sessions WHERE name = ? ORDER BY created_at DESC LIMIT 1')
            .get(`precrime-${type}-${taskId}`);
        return r ? { input: Number(r.i) || 0, output: Number(r.o) || 0, tokens: Number(r.t) || 0, cost: r.c == null ? null : Number(r.c) } : null;
    } catch (_) {
        return null;
    } finally {
        try { if (db) db.close(); } catch (_) {}
    }
}

let _prices = null;   // model id -> { p, c } $ per token
async function priceOf(model) {
    if (!model) return null;
    if (!_prices) {
        try {
            const r = await fetch('https://openrouter.ai/api/v1/models', { signal: AbortSignal.timeout(10000) });
            const j = await r.json();
            _prices = {};
            for (const m of (j.data || [])) if (m.pricing) _prices[m.id] = { p: Number(m.pricing.prompt) || 0, c: Number(m.pricing.completion) || 0 };
        } catch (_) { return null; }
    }
    return _prices[String(model).replace(/^openrouter\//, '')] || null;
}

// "8 searches, 141k tokens, $0.0049" -- whatever is known.
async function spendLine(type, taskId, model) {
    const n = searchesOf(taskId);
    const parts = [`${n} search${n === 1 ? '' : 'es'}`];
    const s = sessionSpend(type, taskId);
    if (s) {
        parts.push(`${Math.round(s.tokens / 1000)}k tokens`);
        let cost = s.cost;
        if (cost == null) { const pr = await priceOf(model); if (pr) cost = s.input * pr.p + s.output * pr.c; }
        if (cost != null) parts.push(`$${cost.toFixed(4)}`);
    }
    return parts.join(', ');
}

// $ for one worker task, or null when unknown.
async function taskCost(type, taskId, model) {
    const s = sessionSpend(type, taskId);
    if (!s) return null;
    if (s.cost != null) return s.cost;
    const pr = await priceOf(model);
    return pr ? s.input * pr.p + s.output * pr.c : null;
}

let _orSpendCache = null;
let _orSpendAt = 0;
let _orStartRemaining = null;
async function openRouterDaySpend() {
    const key = process.env.OPENROUTER_API_KEY;
    if (!key) return null;
    if (_orSpendCache && Date.now() - _orSpendAt < 30000) return _orSpendCache;
    try {
        const r = await fetch('https://openrouter.ai/api/v1/key', {
            headers: { Authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(5000)
        });
        if (!r.ok) return _orSpendCache;
        const j = await r.json();
        const d = j && j.data;
        if (d && (Number.isFinite(Number(d.usage_daily)) || Number.isFinite(Number(d.limit_remaining)))) {
            const remaining = Number.isFinite(Number(d.limit_remaining)) ? Number(d.limit_remaining) : null;
            if (_orStartRemaining == null && remaining != null) _orStartRemaining = remaining;
            const sessionDelta = (_orStartRemaining != null && remaining != null) ? Math.max(0, _orStartRemaining - remaining) : 0;
            _orSpendCache = {
                cost: Math.max(Number(d.usage_daily) || 0, sessionDelta),
                remaining
            };
            _orSpendAt = Date.now();
        }
    } catch (_) {}
    return _orSpendCache;
}

// Every PRECRIME worker session since local midnight: { sessions, tokens, cost, remaining }.
// Merges goose sessions.db with OpenRouter's live usage_daily + session balance delta so
// status reflects real dollars spent even across UTC midnight or when sessions.db is unlogged.
async function daySpend(model) {
    let sessions = 0, input = 0, output = 0, cost = null;
    if (fs.existsSync(SESSIONS_DB)) {
        let db;
        try {
            const { DatabaseSync } = require('node:sqlite');
            db = new DatabaseSync(SESSIONS_DB, { readOnly: true });
            const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
            const since = midnight.toISOString().replace('T', ' ').slice(0, 19);   // stored as UTC text
            const r = db.prepare("SELECT count(*) n, sum(accumulated_input_tokens) i, sum(accumulated_output_tokens) o, sum(accumulated_cost) c FROM sessions WHERE name LIKE 'precrime-%' AND created_at >= ?").get(since);
            sessions = Number(r.n) || 0;
            input = Number(r.i) || 0;
            output = Number(r.o) || 0;
            cost = r.c == null ? null : Number(r.c);
            if ((cost == null || cost === 0) && (input + output) > 0) {
                const pr = await priceOf(model);
                if (pr) cost = input * pr.p + output * pr.c;
            }
        } catch (_) {
        } finally {
            try { if (db) db.close(); } catch (_) {}
        }
    }
    const orSpend = await openRouterDaySpend();
    if (orSpend) {
        cost = Math.max(cost || 0, orSpend.cost || 0);
    }
    return { sessions, tokens: input + output, cost, remaining: orSpend ? orSpend.remaining : null };
}

module.exports = { countSearch, searchesOf, forget, emailsIn, noteSeen, sawEmail, sessionSpend, spendLine, taskCost, daySpend, openRouterDaySpend };
