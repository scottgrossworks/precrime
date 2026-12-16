// ============================================================================
// urlLedger.js -- token ROI guard on every page PRECRIME opens (2026-11-27).
//
// All browsing (pipeline `browse`, `web_search`, and the web_mcp worker tools
// that route through them) passes here first:
//   1. FILTER: a URL or search hit whose url/title/snippet names a banned term, a
//      competitor trade, a seller-list page shape, or an out-of-area state is never
//      opened (same admissionHit rule add_sources uses; VALUE_PROP is the source).
//   2. LEDGER: a page already read in the last LEDGER_DAYS is not opened again; its
//      facts are already in the dossier/factlets. Registered scrape sources are
//      exempt (their own yield-aware cooldown governs re-reads), and the user's own
//      explicit request (force) always opens.
//   3. SEARCH CACHE: the same query within LEDGER_DAYS returns the stored hits.
// Measured before this guard: the same pages were opened 10-20 times each.
// Ledger persists in data/.url_ledger.json (history, not deducible at runtime).
// ============================================================================
'use strict';

const fs = require('fs');
const path = require('path');
const { dedupKey } = require('./sourceStore');
const { PRECRIME_CONFIG } = require('./runtime');

const LEDGER_DAYS = Number.isFinite(Number(PRECRIME_CONFIG.urlLedgerDays)) ? Number(PRECRIME_CONFIG.urlLedgerDays) : 7;
const TTL_MS = LEDGER_DAYS * 86400000;
// An ask post ("looking for a <trade>", "ISO", "any recommendations") on a social or forum
// host names the trade because the poster WANTS it: that is demand, never a competitor page.
// Vendor sites say "looking for a <trade>?" too, so the override is limited to those hosts.
const ASK_RE = /\b(looking for|in search of|iso|recommend(ation)?s?|need(ed|s)? (a|an|some)|hiring|want(ed)? to hire|seeking|anyone (know|have|use))\b/i;
const ASK_HOST_RE = /^https?:\/\/([a-z0-9-]+\.)*(facebook|instagram|linkedin|reddit|nextdoor|x|twitter|threads|tiktok|craigslist|quora)\.(com|net|org)\//i;
// Dead / zero-buyer hosts observed burning worker cycles (2026-12-15):
// - specialevents.lacity.gov: raw municipal street-closure permit stubs (Council District offices, not buyers)
// - tiktok.com/@.../video/...: video player pages that yield no organizer contact email in web-fetcher
const DEAD_HOST_RE = /^https?:\/\/([a-z0-9-]+\.)*(specialevents\.lacity\.gov|tiktok\.com)\b/i;
function blockReason(admissionHit, url, text) {
    if (DEAD_HOST_RE.test(String(url || ''))) return 'dead_host';
    // URL slugs hide trade words behind separators ("caricature-artist"): add a spaced copy.
    const slug = String(url || '').replace(/^https?:\/\//i, '').replace(/[-_/.+?=&%]+/g, ' ');
    const why = admissionHit({ label: `${text || ''} ${slug}` }, url || '', null);
    if (why && why.startsWith('competitor_seller') && ASK_HOST_RE.test(String(url || '')) && ASK_RE.test(text || '')) return null;
    return why;
}

function createUrlLedger({ root, admissionHit, isSource }) {
    const file = path.join(root, 'data', '.url_ledger.json');
    let state = { pages: {}, searches: {} };
    try { state = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
    state.pages = state.pages || {}; state.searches = state.searches || {};

    function save() {
        const cutoff = Date.now() - TTL_MS;
        for (const k of Object.keys(state.pages)) if (state.pages[k].at < cutoff) delete state.pages[k];
        for (const k of Object.keys(state.searches)) if (state.searches[k].at < cutoff) delete state.searches[k];
        try { fs.writeFileSync(file, JSON.stringify(state)); } catch (_) {}
    }

    // null = open it; otherwise { skipped:true, reason, hint } to hand back instead.
    function checkPage(url, force) {
        if (force) return null;
        const hit = blockReason(admissionHit, url, '');
        if (hit) return { skipped: true, url, reason: `not_opened:${hit}`,
            hint: 'This page is a competitor, a banned category, a seller list or out of the service area. Do not open it; move on.' };
        if (isSource(url)) return null;
        const seen = state.pages[dedupKey(url)];
        if (seen && Date.now() - seen.at < TTL_MS) {
            return { skipped: true, url, reason: 'already_read',
                hint: `Already read on ${new Date(seen.at).toISOString().slice(0, 10)}; its facts are in the DB. Do not reopen it; use what you have or try a different, specific page.` };
        }
        return null;
    }
    function recordPage(url) { state.pages[dedupKey(url)] = { at: Date.now() }; save(); }

    // Drop hits that must not be opened, and hits already read (the worker would only reopen them).
    function filterHits(hits) {
        const kept = [];
        let dropped = 0;
        for (const h of hits || []) {
            const why = blockReason(admissionHit, h.url, `${h.title || ''} ${h.content || ''}`);
            const seen = state.pages[dedupKey(h.url || '')];
            if (why || (seen && Date.now() - seen.at < TTL_MS && !isSource(h.url || ''))) { dropped++; continue; }
            kept.push(h);
        }
        return { kept, dropped };
    }
    function cachedSearch(query) {
        const s = state.searches[String(query).trim().toLowerCase()];
        return s && Date.now() - s.at < TTL_MS ? s.results : null;
    }
    function recordSearch(query, results) {
        state.searches[String(query).trim().toLowerCase()] = { at: Date.now(), results };
        save();
    }
    return { checkPage, recordPage, filterHits, cachedSearch, recordSearch };
}

module.exports = { createUrlLedger };
