// ============================================================================
// gmailState.js -- ONE EMAIL PER CLIENT PER CYCLE (2026-12-11).
//
// The seller's Gmail Sent folder is the record of who was emailed, not the DB: the seller
// writes to people by hand too, and the same address often sits on several client rows.
// Before ANY draft is made, lastSentTo() asks Gmail (read-only, the bounce-sweep token,
// every mailbox) when that address was last written to. Emailed within recontactAfterDays
// (default 300) = no draft: no reply means not interested, and a second email is bombarding.
// Emailed longer ago = a new cycle, the annual buyer can be asked again.
//
// The 2026-12-10 follow-up lane (second-try emails to non-repliers) is REMOVED by the
// seller's rule above.
//
// Config (precrime_config.json "followUp"): recontactAfterDays.
// ============================================================================

const { _getTokens } = require('./bounceSweep');
const { PRECRIME_CONFIG } = require('./runtime');

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

function followUpConfig() {
    const f = (PRECRIME_CONFIG && PRECRIME_CONFIG.followUp) || {};
    return { recontactAfterDays: Number(f.recontactAfterDays) > 0 ? Number(f.recontactAfterDays) : 300 };
}

async function _gm(path, token) {
    const r = await fetch(API + path, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`gmail ${r.status}`);
    return r.json();
}

// Newest message the seller SENT to this address within `days`, across every mailbox:
// a Date, or null when none. Throws when Gmail cannot be read (the caller decides).
async function lastSentTo(email, days) {
    const tokens = await _getTokens();
    if (!tokens || !tokens.length) throw new Error('no Gmail token');
    let last = 0;
    for (const t of tokens) {
        const j = await _gm(`/messages?maxResults=1&q=${encodeURIComponent(`in:sent to:${email} newer_than:${days}d`)}`, t);
        const m = (j.messages || [])[0];
        if (m) last = Math.max(last, Number((await _gm(`/messages/${m.id}?format=minimal`, t)).internalDate) || 0);
    }
    return last ? new Date(last) : null;
}

module.exports = { followUpConfig, lastSentTo };
