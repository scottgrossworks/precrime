// ============================================================================
// gmailState.js -- CONTACTED MEANS SENT (2026-12-10).
//
// PRECRIME used to mark a client "contacted" the moment its draft landed in Gmail Drafts,
// then never looked again: no idea whether the seller sent it, whether anyone answered,
// or whether a follow-up was due. The leed went cold forever, and the planner re-found the
// same clients as if they were new.
//
// This module reads the TRUTH from Gmail (read-only, the same token the bounce sweep uses,
// every mailbox the seller sends from) for the clients PRECRIME has drafted to recently and
// who still have an occasion ahead. Nothing is stored in the DB: the state is deducible from
// Gmail, so it is computed and held in memory, refreshed every 30 minutes.
//
// States, per client (windowDays back, default 120):
//   not_sent         PRECRIME drafted after the last real send: the draft sits unsent (or was
//                    deleted). It is the seller's move.
//   waiting          sent once, no reply yet, younger than afterDays.
//   follow_up_ready  sent once, no reply after afterDays (default 7), occasion still ahead.
//   followed_up      sent twice or more, no reply: done for this occasion.
//   replied          the client wrote back: a conversation, the seller handles it.
//
// Config (precrime_config.json "followUp"): afterDays, windowDays, recontactAfterDays.
// ============================================================================

const { _getTokens } = require('./bounceSweep');
const { PRECRIME_CONFIG } = require('./runtime');

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const REFRESH_MS = 30 * 60000;

function followUpConfig() {
    const f = (PRECRIME_CONFIG && PRECRIME_CONFIG.followUp) || {};
    const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
    return {
        afterDays: num(f.afterDays, 7),
        windowDays: num(f.windowDays, 120),
        recontactAfterDays: num(f.recontactAfterDays, 300)
    };
}

let _snap = { at: null, reason: 'not checked yet', rows: [] };
let _running = null;

async function _gm(path, token) {
    const r = await fetch(API + path, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`gmail ${r.status}`);
    return r.json();
}

// Newest matching message across every mailbox: { n, last (ms) }. Gmail lists newest first.
async function _newest(q, tokens) {
    let n = 0, last = 0;
    for (const t of tokens) {
        const j = await _gm(`/messages?maxResults=10&q=${encodeURIComponent(q)}`, t);
        const ms = j.messages || [];
        n += ms.length;
        if (ms[0]) {
            const m = await _gm(`/messages/${ms[0].id}?format=minimal`, t);
            last = Math.max(last, Number(m.internalDate) || 0);
        }
    }
    return { n, last };
}

function _state(c, sent, reply, cfg, now) {
    const drafted = c.sentAt ? new Date(c.sentAt).getTime() : 0;
    // A PRECRIME draft newer than the last real send (10 min slack): it has not been sent.
    if (!sent.n || drafted > sent.last + 10 * 60000) return 'not_sent';
    if (reply.n) return 'replied';
    if (sent.n >= 2) return 'followed_up';
    return now - sent.last >= cfg.afterDays * 86400000 ? 'follow_up_ready' : 'waiting';
}

// Recompute the snapshot. Candidates: clients with an email, drafted to by PRECRIME inside
// windowDays, with a booking still ahead inside the target dates. Never throws.
async function refresh(prisma, opts = {}) {
    if (_running) return _running;
    _running = (async () => {
        const cfg = followUpConfig();
        const now = Date.now();
        try {
            const tokens = await _getTokens();
            if (!tokens.length) { _snap = { at: new Date(), reason: 'Gmail not readable (no token on :7000)', rows: [] }; return _snap; }
            const since = new Date(now - cfg.windowDays * 86400000);
            const ahead = { gte: new Date(now) };
            if (opts.latestBookingDate) ahead.lte = new Date(opts.latestBookingDate + 'T23:59:59Z');
            const clients = await prisma.client.findMany({
                where: { email: { not: null }, sentAt: { gte: since }, bookings: { some: { startDate: ahead } } },
                select: { id: true, name: true, company: true, email: true, sentAt: true,
                          bookings: { where: { startDate: ahead }, orderBy: { startDate: 'asc' }, take: 1,
                                      select: { id: true, title: true, startDate: true, source: true } } }
            });
            // One row per address (duplicate client rows share an inbox).
            const byEmail = new Map();
            for (const c of clients) {
                const k = String(c.email).trim().toLowerCase();
                const prev = byEmail.get(k);
                if (!prev || new Date(c.sentAt) > new Date(prev.sentAt)) byEmail.set(k, c);
            }
            const list = [...byEmail.values()];
            const rows = [];
            const work = async (c) => {
                const e = String(c.email).trim();
                const sent = await _newest(`in:sent to:${e} newer_than:${cfg.windowDays}d`, tokens);
                const reply = await _newest(`from:${e} newer_than:${cfg.windowDays}d`, tokens);
                const b = c.bookings[0];
                rows.push({
                    clientId: c.id, name: c.name || c.company || e, email: e,
                    state: _state(c, sent, reply, cfg, now),
                    lastSent: sent.last ? new Date(sent.last) : null, sends: sent.n,
                    bookingId: b.id, bookingTitle: b.title, startDate: b.startDate,
                    predicted: /^(predicted:|square:forward:)/.test(String(b.source || ''))
                });
            };
            let i = 0, failed = 0;
            await Promise.all(Array.from({ length: 6 }, async () => {
                while (i < list.length) { const c = list[i++]; try { await work(c); } catch (_) { failed++; } }
            }));
            rows.sort((a, b) => new Date(a.startDate) - new Date(b.startDate));
            _snap = { at: new Date(), reason: failed ? `${failed} address(es) could not be read` : null, rows };
        } catch (e) {
            _snap = { at: new Date(), reason: `Gmail check failed: ${e.message}`, rows: _snap.rows };
        }
        return _snap;
    })();
    try { return await _running; } finally { _running = null; }
}

function snapshot() { return _snap; }

// A follow-up was just drafted for this client: until Gmail shows it sent, it is not_sent.
function markDrafted(clientId) {
    for (const r of _snap.rows) if (r.clientId === clientId) r.state = 'not_sent';
}

function startAutoRefresh(prisma, opts) {
    const run = () => refresh(prisma, opts).catch(() => {});
    setTimeout(run, 15000);
    setInterval(run, REFRESH_MS).unref();
}

const STATE_LABEL = {
    follow_up_ready: 'sent, no reply',
    not_sent: 'drafted, NOT sent',
    waiting: 'sent, waiting',
    followed_up: 'followed up, no reply',
    replied: 'REPLIED'
};

module.exports = { refresh, snapshot, markDrafted, startAutoRefresh, followUpConfig, STATE_LABEL };
