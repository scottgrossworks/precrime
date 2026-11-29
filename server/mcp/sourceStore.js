// sourceStore.js -- markdown-backed source store + ephemeral in-memory index.
//
// THE per-channel markdown files are the single source of truth for scrape
// sources (bootstrap by hand; the server appends discoveries). This module is
// the ONLY code that reads or writes those files. It imports fs/path and
// nothing else -- no Prisma, no MCP, no HTTP -- mirroring the db.js boundary.
//
// Scrape-state is EPHEMERAL: claimed / scrapedThisRun / clientsFound / lastError
// live only in the in-memory index for the life of the process and are NEVER
// written back to markdown. A fresh process starts with every source unscraped,
// which is correct for demand-sensing (re-scraping a blog catches new events).
//
// Single-writer discipline: workers never touch the files. They emit one
// structured add_sources call; the server appends here. The conductor is the
// single dispatcher, so nextSource() handing out one URL at a time from the
// in-memory index is sufficient claim coordination -- no DB row, no file lock.
'use strict';

const fs = require('fs');
const path = require('path');

// Mirrors mcp_server.js. Kept here so the module is self-contained; mcp_server
// can import these from the store in a later step to remove the duplication.
const VALID_CHANNELS = new Set(['directory', 'rss', 'fb', 'ig', 'reddit', 'x', 'blog', 'website']);
const BROWSER_ONLY_CHANNELS = ['fb', 'ig', 'x'];

// Source lists are DEPLOYMENT DATA, not templated skill content: they live under
// <root>/data/sources/ so they grow per-deployment (driven by VALUE_PROP) and are
// never overwritten by a rebuild. The PRECRIME source repo ships only empty
// placeholders; each deployment's list grows here.
// channel -> { rel: markdown path relative to root, format: parser }
const CHANNEL_FILES = {
    directory: { rel: 'data/sources/directory.md', format: 'directory' },
    rss:       { rel: 'data/sources/rss.md',       format: 'rss' },
    fb:        { rel: 'data/sources/fb.md',         format: 'plain' },
    ig:        { rel: 'data/sources/ig.md',         format: 'handle' },
    reddit:    { rel: 'data/sources/reddit.md',     format: 'handle' },
    x:         { rel: 'data/sources/x.md',          format: 'handle' },
    website:   { rel: 'data/sources/website.md',    format: 'plain' },
    blog:      { rel: 'data/sources/blog.md',       format: 'plain' }
};

function normalizeSourceUrl(input, channel) {
    const raw = (input || '').trim();
    if (!raw) return null;
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw;
    if (channel === 'reddit') {
        const sub = raw.replace(/^r\//i, '').replace(/^\//, '');
        return `https://www.reddit.com/r/${sub}`;
    }
    if (channel === 'ig') {
        if (raw.startsWith('@')) return `https://www.instagram.com/${raw.slice(1)}/`;
        if (raw.startsWith('#')) return `https://www.instagram.com/explore/tags/${raw.slice(1)}/`;
        return `https://www.instagram.com/${raw}/`;
    }
    if (channel === 'x') {
        if (raw.startsWith('@')) return `https://x.com/${raw.slice(1)}`;
        if (raw.startsWith('#')) return `https://x.com/hashtag/${raw.slice(1)}`;
        return `https://x.com/search?q=${encodeURIComponent(raw)}`;
    }
    return `https://${raw}`;
}

function inferSubtype(input, channel) {
    const raw = (input || '').trim();
    if (channel === 'ig') return raw.startsWith('#') ? 'hashtag' : 'account';
    if (channel === 'reddit') return 'subreddit';
    if (channel === 'x') {
        if (raw.startsWith('@')) return 'account';
        if (raw.startsWith('#')) return 'hashtag';
        return 'keyword';
    }
    if (channel === 'rss') return 'feed';
    if (channel === 'directory') return 'directory';
    return null;
}

// Canonical dedup key: case-insensitive, trailing slashes stripped, so
// "http://Example.com/" and "http://example.com" collapse to one source.
function dedupKey(url) {
    return String(url || '').toLowerCase().replace(/\/+$/, '');
}

// Parse one non-comment line into an entry, per the channel's format. Returns
// null when the line yields no URL.
function parseLine(line, channel, format) {
    const parts = line.split('|').map(p => p.trim());
    const rawUrl = parts[0];
    if (!rawUrl) return null;
    const url = normalizeSourceUrl(rawUrl, channel);
    if (!url) return null;
    if (format === 'rss') {
        return { url, channel, subtype: 'feed', label: parts[1] || null, category: parts[2] || null };
    }
    if (format === 'directory') {
        return { url, channel, subtype: parts[1] || 'directory', label: null, category: parts[1] || null };
    }
    if (format === 'handle') {
        return { url, channel, subtype: inferSubtype(rawUrl, channel), label: null, category: null };
    }
    // plain
    return { url, channel, subtype: inferSubtype(rawUrl, channel), label: parts[1] || null, category: parts[2] || null };
}

// Render an entry back to a markdown line for append. Trailing empty fields are
// dropped so files stay clean. Handle channels store the full normalized URL.
function renderLine(entry) {
    const cells = [entry.url];
    if (entry.label) cells.push(entry.label);
    if (entry.category && entry.category !== entry.label) cells.push(entry.category);
    return cells.join(' | ');
}

function createSourceStore({ root }) {
    if (!root) throw new Error('createSourceStore requires { root }');
    // key: dedupKey(url) -> { url, channel, subtype, label, category,
    //                         scrapedThisRun, claimed, clientsFound, lastError }
    const index = new Map();

    // PERSISTED SCRAPE RECENCY (2026-07-14): scrapedThisRun is per-process, so every
    // restart made readySources hand out the SAME first-N sources in file order --
    // restart-heavy use re-scraped the same 3 directories forever while fb/ig (late in
    // file order) never surfaced. This sidecar maps dedupKey -> scrape state;
    // readySources prefers never-scraped, then longest-ago. Markdown files stay the
    // single source of truth for WHAT the sources are; this file only records WHEN.
    //
    // YIELD-AWARE COOLDOWN (2026-08-14, Scott's rule): once discovered and processed,
    // a source must NOT be re-scraped over and over re-finding the same clients.
    // Sidecar values are now { at, found } (pre-2026-08-14 entries are bare epoch-ms
    // numbers; stateOf() reads both). A source is only re-offered after its cooldown:
    // fertile (yielded clients last scrape) comes back quickly -- fresh demand appears
    // on live channels -- while barren waits out a long fallow period. When every
    // source of a channel is cooling, the queue reads EMPTY and the planner's
    // discovery audit hunts NEW sources instead of re-grinding old ones.
    const FERTILE_COOLDOWN_MS = 2 * 24 * 60 * 60 * 1000;    // yielded -> re-sense in 2d
    const BARREN_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;    // yielded nothing -> 14d fallow
    const scrapeStatePath = path.resolve(root, 'data', '.source_scrape_state.json');
    let scrapeState = {};
    function loadScrapeState() {
        try { scrapeState = JSON.parse(fs.readFileSync(scrapeStatePath, 'utf8')) || {}; }
        catch (_) { scrapeState = {}; }
    }
    function saveScrapeState() {
        try { fs.writeFileSync(scrapeStatePath, JSON.stringify(scrapeState)); } catch (_) {}
    }
    function stateOf(key) {
        const v = scrapeState[key];
        if (v == null) return { at: 0, found: 0 };
        if (typeof v === 'number') return { at: v, found: 0 };   // legacy bare timestamp
        return { at: v.at || 0, found: v.found || 0 };
    }
    function inCooldown(key, now) {
        const s = stateOf(key);
        if (!s.at) return false;
        return (now - s.at) < (s.found > 0 ? FERTILE_COOLDOWN_MS : BARREN_COOLDOWN_MS);
    }

    function fullPath(channel) {
        return path.resolve(root, CHANNEL_FILES[channel].rel);
    }

    // Read every channel file into the index. Missing files are simply empty.
    function load() {
        index.clear();
        loadScrapeState();
        for (const channel of Object.keys(CHANNEL_FILES)) {
            const file = fullPath(channel);
            if (!fs.existsSync(file)) continue;
            const lines = fs.readFileSync(file, 'utf8')
                .split('\n')
                .map(l => l.trim())
                .filter(l => l && !l.startsWith('#'));
            for (const line of lines) {
                const entry = parseLine(line, channel, CHANNEL_FILES[channel].format);
                if (!entry) continue;
                const key = dedupKey(entry.url);
                if (index.has(key)) continue;
                index.set(key, {
                    ...entry,
                    scrapedThisRun: false,
                    claimed: false,
                    clientsFound: 0,
                    lastError: null
                });
            }
        }
        return counts();
    }

    // Append new sources to their channel files (sole-writer). Dedup on the
    // canonical key against the in-memory index. Returns add/dup/invalid counts.
    function addSources(entries) {
        let added = 0, duplicates = 0, invalid = 0;
        const list = Array.isArray(entries) ? entries : [];
        for (const e of list) {
            const channel = e && e.channel;
            if (!channel || !VALID_CHANNELS.has(channel)) { invalid++; continue; }
            const url = normalizeSourceUrl(e.url, channel);
            if (!url) { invalid++; continue; }
            const key = dedupKey(url);
            if (index.has(key)) { duplicates++; continue; }
            const entry = {
                url,
                channel,
                subtype: e.subtype || inferSubtype(e.url, channel),
                label: e.label || null,
                category: e.category || null
            };
            try {
                appendLine(channel, entry);
            } catch (err) {
                invalid++;
                continue;
            }
            index.set(key, { ...entry, scrapedThisRun: false, claimed: false, clientsFound: 0, lastError: null });
            added++;
        }
        return { added, duplicates, invalid };
    }

    function appendLine(channel, entry) {
        const file = fullPath(channel);
        if (!fs.existsSync(file)) {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file,
                `# ${channel} sources -- single source of truth. Bootstrap by hand; the server appends discoveries.\n` +
                `# format: <url> | <label?> | <category?>\n`, 'utf8');
        }
        fs.appendFileSync(file, renderLine(entry) + '\n', 'utf8');
    }

    // Hand out one unscraped, unclaimed source. Default excludes browser-only
    // channels (fb/ig/x) unless a channel is explicitly requested -- mirrors the
    // old next_source behavior. Marks the returned source claimed for this run.
    function nextSource(channel) {
        if (channel && !VALID_CHANNELS.has(channel)) {
            return { status: 'INVALID_CHANNEL', channel };
        }
        const now = Date.now();
        for (const entry of index.values()) {
            if (entry.scrapedThisRun || entry.claimed) continue;
            if (inCooldown(dedupKey(entry.url), now)) continue;   // yield-aware fallow (2026-08-14)
            if (channel) {
                if (entry.channel !== channel) continue;
            } else if (BROWSER_ONLY_CHANNELS.includes(entry.channel)) {
                continue;
            }
            entry.claimed = true;
            return {
                status: 'CLAIMED',
                url: entry.url,
                channel: entry.channel,
                subtype: entry.subtype,
                label: entry.label,
                category: entry.category
            };
        }
        return { status: 'QUEUE_EMPTY', channel: channel || null };
    }

    // Pick up to `limit` ready (unscraped & unclaimed) sources for the planner to
    // bake into SCRAPE_SOURCE tasks, marking each claimed so it is not re-assigned
    // this run. excludeChannels skips whole channels (e.g. fb/ig headless);
    // excludeUrls skips already-planned URLs. The conductor is the single
    // dispatcher, so claim coordination is this in-memory marking -- no DB row.
    function readySources({ limit = 1, excludeChannels = [], excludeUrls = [], onlyChannels = null } = {}) {
        const exclude = new Set((excludeUrls || []).map(dedupKey));
        const skipChan = new Set(excludeChannels || []);
        const only = (onlyChannels && onlyChannels.length) ? new Set(onlyChannels) : null;
        // Collect ALL eligible entries, then order by persisted recency: never-scraped
        // first (0), then longest-ago-scraped. This is what gives every source -- fb/ig
        // included -- a fair turn across restarts, instead of file-order-forever.
        const candidates = [];
        const now = Date.now();
        for (const entry of index.values()) {
            if (entry.scrapedThisRun || entry.claimed) continue;
            if (inCooldown(dedupKey(entry.url), now)) continue;   // yield-aware fallow (2026-08-14)
            if (only && !only.has(entry.channel)) continue;
            if (skipChan.has(entry.channel)) continue;
            if (exclude.has(dedupKey(entry.url))) continue;
            candidates.push(entry);
        }
        candidates.sort((a, b) =>
            stateOf(dedupKey(a.url)).at - stateOf(dedupKey(b.url)).at);
        const picked = [];
        for (const entry of candidates) {
            if (picked.length >= limit) break;
            entry.claimed = true;
            picked.push({
                url: entry.url, channel: entry.channel,
                subtype: entry.subtype, label: entry.label, category: entry.category
            });
        }
        return picked;
    }

    // Record a scrape result: in-memory flags + the persisted recency sidecar (never
    // written to markdown -- the markdown stays pure source-of-truth for WHAT to scrape).
    function markSource(url, { clientsFound = 0, failedReason = null } = {}) {
        const entry = index.get(dedupKey(url));
        if (!entry) return { status: 'NOT_FOUND', url };
        entry.scrapedThisRun = true;
        entry.claimed = false;
        entry.clientsFound = clientsFound;
        entry.lastError = failedReason;
        // { at, found }: the yield drives the re-scrape cooldown (2026-08-14).
        scrapeState[dedupKey(url)] = { at: Date.now(), found: clientsFound };
        saveScrapeState();
        return { status: 'MARKED', url: entry.url, clientsFound, failedReason };
    }

    // Per-channel counts for status: total, unscraped, claimed (this run), and
    // ready (unscraped AND unclaimed). Scrape-state is ephemeral, so there is no
    // cross-run "stale" notion -- a fresh process sees everything unscraped.
    function counts() {
        const byChannel = {};
        let total = 0, unscraped = 0;
        for (const entry of index.values()) {
            const c = byChannel[entry.channel] ||
                (byChannel[entry.channel] = { total: 0, unscraped: 0, claimed: 0, ready: 0 });
            c.total++; total++;
            if (!entry.scrapedThisRun) {
                c.unscraped++; unscraped++;
                if (entry.claimed) c.claimed++; else c.ready++;
            }
        }
        return { byChannel, total, unscraped };
    }

    // Per-channel adequacy view for the planner's discovery audit (2026-08-14).
    // ready = scrapeable RIGHT NOW (unclaimed, unscraped this run, off cooldown);
    // cooling = benched by the yield cooldown; foundInWindow = clients this
    // channel yielded in the last windowDays. The audit reads NUMBERS only --
    // what to hunt for a thin channel is the discovery worker's VALUE_PROP
    // decision at run time, never a category hardcoded here.
    function channelHealth(windowDays = 14) {
        const now = Date.now();
        const windowStart = now - windowDays * 24 * 60 * 60 * 1000;
        const health = {};
        for (const channel of Object.keys(CHANNEL_FILES)) {
            health[channel] = { total: 0, ready: 0, cooling: 0, foundInWindow: 0, scrapedInWindow: 0 };
        }
        for (const entry of index.values()) {
            const h = health[entry.channel];
            if (!h) continue;
            h.total++;
            const key = dedupKey(entry.url);
            const s = stateOf(key);
            if (s.at && s.at >= windowStart) { h.foundInWindow += s.found; h.scrapedInWindow++; }
            if (entry.scrapedThisRun || entry.claimed) continue;
            if (inCooldown(key, now)) { h.cooling++; continue; }
            h.ready++;
        }
        return health;
    }

    // True when url is a registered scrape source (its own yield-aware cooldown governs re-reads).
    function has(url) { return index.has(dedupKey(url)); }

    return { load, addSources, nextSource, readySources, markSource, counts, channelHealth, has };
}

module.exports = {
    createSourceStore,
    normalizeSourceUrl,
    inferSubtype,
    dedupKey,
    VALID_CHANNELS,
    BROWSER_ONLY_CHANNELS,
    CHANNEL_FILES
};
