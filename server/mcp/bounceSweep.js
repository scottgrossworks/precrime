// ============================================================================
// bounceSweep.js -- read Gmail for hard-bounce (mailer-daemon) notices and
// return the undeliverable recipient addresses. Procedural, zero-LLM. Borrows
// the OAuth token the Gmail MCP already shares on http://127.0.0.1:7000/token,
// so PRECRIME reads Gmail with the SAME credentials that send it -- no second
// auth, no public endpoint, no Pub/Sub. Requires the extension's OAuth scopes
// to include gmail.readonly (added to INVOICER manifest 2026-07-13); until the
// user re-consents, the Gmail API returns 403 and this cleanly returns [].
// ============================================================================

// The Gmail MCP's token-sharing endpoint (mcp_gmail.js: GET /token).
// ONE Gmail authority on :7000 (2026-08-03): the INVOICER extension authorizes
// against :7000, and every Gmail client on this machine -- the extension, this
// bounce sweep, precrime's stdio gmail instances -- shares that ONE token via
// GET /token. Port 3001 was a second, separate token store nobody ever filled:
// the extension's token landed on :7000 while this sweep polled :3001 forever.
const TOKEN_URL = process.env.PRECRIME_GMAIL_TOKEN_URL || 'http://127.0.0.1:7000/token';
// Recent daemon mail. 7 days so a notice is still caught when PRECRIME was off for a few
// days; clearing an already-cleared address is a no-op.
const BOUNCE_QUERY = 'from:mailer-daemon@googlemail.com OR from:postmaster newer_than:7d';
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';

function b64urlDecode(data) {
    if (!data) return '';
    try { return Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); }
    catch (_) { return ''; }
}

// Walk a Gmail message payload tree and concatenate every part's decoded text.
function collectText(payload) {
    if (!payload) return '';
    let out = '';
    if (payload.body && payload.body.data) out += b64urlDecode(payload.body.data) + '\n';
    if (Array.isArray(payload.parts)) for (const p of payload.parts) out += collectText(p);
    return out;
}

// Extract failed recipient addresses from one bounce message's text.
// PERMANENT (Status 5.x.x / Action: failed) AND TEMPORARY (Status 4.x.x / Action: delayed /
// "temporary problem delivering") both count (Scott, 2026-12-01): an address Gmail could not
// deliver to is not worth another draft. The address comes from the DSN `Final-Recipient`
// line, or from Gmail's own sentence ("...delivering your message to x@y.com").
function extractHardBounces(text) {
    if (!text) return [];
    const emails = new Set();
    const failed = /\bStatus:\s*[45]\.\d+\.\d+/i.test(text) || /Action:\s*(failed|delayed)/i.test(text)
        || /temporary problem delivering|wasn.t delivered|could(n.t| not) be delivered|delivery (has )?failed/i.test(text);
    if (!failed) return [];
    const add = (a) => { const addr = String(a).trim().toLowerCase().replace(/[.,;]+$/, ''); if (addr.includes('@')) emails.add(addr); };
    let m;
    const re = /Final-Recipient:\s*rfc822;\s*<?([^\s<>]+@[^\s<>]+?)>?\s/gi;
    while ((m = re.exec(text)) !== null) add(m[1]);
    const said = /(?:delivering your message to|wasn.t delivered to|delivered to)\s+<?([^\s<>]+@[^\s<>]+)/gi;
    while ((m = said.exec(text)) !== null) add(m[1]);
    return Array.from(emails);
}

async function _getToken() {
    try {
        // Bounces land in the seller's mailbox: ask for that account's token first (2026-11-30).
        let want = '';
        try { want = String((require('./runtime').VALUE_PROP || {}).email || '').trim().toLowerCase(); } catch (_) {}
        if (want) {
            const r = await fetch(`${TOKEN_URL}?account=${encodeURIComponent(want)}`, { signal: AbortSignal.timeout(3000) });
            if (r.ok) { const j = await r.json(); if (j && j.token) return j.token; }
        }
        const res = await fetch(TOKEN_URL, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) return null;
        const j = await res.json();
        return (j && j.token) || null;
    } catch (_) { return null; }
}

async function _gmail(path, token) {
    const res = await fetch(GMAIL_API + path, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
        const err = new Error(`gmail ${res.status}`);
        err.status = res.status;
        throw err;
    }
    return res.json();
}

// Return { addresses: string[], scanned: number, reason?: string }. Never throws;
// a missing token / 403 (scope not yet granted) / network error yields an empty
// result with a reason, so the caller (an in-process task) always completes cleanly.
async function sweepBounces() {
    const token = await _getToken();
    if (!token) return { addresses: [], scanned: 0, reason: 'no_gmail_token' };
    let list;
    try {
        list = await _gmail(`/messages?q=${encodeURIComponent(BOUNCE_QUERY)}&maxResults=25`, token);
    } catch (e) {
        return { addresses: [], scanned: 0, reason: e.status === 403 ? 'gmail_readonly_scope_missing' : `gmail_error:${e.message}` };
    }
    const ids = (list.messages || []).map(m => m.id);
    const found = new Set();
    let scanned = 0;
    for (const id of ids) {
        try {
            const msg = await _gmail(`/messages/${id}?format=full`, token);
            scanned++;
            for (const addr of extractHardBounces(collectText(msg.payload))) found.add(addr);
        } catch (_) { /* skip a single unreadable message */ }
    }
    return { addresses: Array.from(found), scanned };
}

module.exports = { sweepBounces, extractHardBounces, collectText };
