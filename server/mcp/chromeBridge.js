// chromeBridge.js -- transient MCP client for the mcp-chrome bridge (2026-07-19)
//
// Gives the INTERACTIVE orchestrator its Chrome back without re-registering the
// bridge as a goose extension: the pipeline `browse` action calls browseUrl(),
// which opens a SHORT-LIVED MCP session on http://127.0.0.1:12306/mcp
// (initialize -> chrome_navigate -> chrome_get_web_content -> DELETE), so the
// user's logged-in Chrome (Facebook, Instagram, any signed-in site) is reachable
// on demand from ANY caller of the pipeline -- while background fb/ig workers
// keep their own serialized sessions. All access flows through THIS server;
// nobody holds the bridge open. Calls are serialized in-module (one browse at a
// time) so concurrent orchestrator requests never race each other.

const BRIDGE_URL = 'http://127.0.0.1:12306/mcp';
const BRIDGE_TIMEOUT_MS = 25000;
const MAX_TEXT_CHARS = 9000;   // lean: cap page text like tavily_lean does

// PER-DOMAIN PACING + BLOCK COOLDOWN (2026-07-20): reddit's perimeter security
// blocked us after back-to-back machine-speed fetches. Because EVERY browse call
// already serializes through this module's queue, pacing here is global across
// all callers (workers, orchestrator, signal drills) with zero coordination:
//  - min gap per registrable domain (config browsePacingMs, default 10s) with
//    ±30% jitter -- a FIXED interval is itself a bot signature;
//  - a bot-block page (detected in the returned text) puts that domain on a
//    45-min do-not-touch cooldown, machine-enforced: knocking again after being
//    caught is how a temporary gate becomes an IP/account-level ban.
// In-memory state -- resets with the process, like the bridge queue itself.
const PACING_MS = (() => {
    try {
        const v = Number(require('./runtime').PRECRIME_CONFIG.browsePacingMs);
        return Number.isFinite(v) && v >= 0 ? v : 30000;
    } catch (_) { return 30000; }
})();
const BLOCK_COOLDOWN_MS = 45 * 60 * 1000;
const BLOCK_RE = /blocked by network security|verify (that )?you are (a )?human|are you a robot|unusual traffic from your|attention required.{0,40}cloudflare|access to this page has been denied/i;
const _domainState = new Map();   // registrable domain -> { lastHitAt, coolUntil }

function _domainOf(url) {
    try {
        const host = new URL(url).hostname.toLowerCase();
        const parts = host.split('.');
        return parts.length > 2 ? parts.slice(-2).join('.') : host;  // old.reddit.com -> reddit.com
    } catch (_) { return String(url); }
}

// Parse a bridge response: SSE ("event: message\ndata: {...}") or plain JSON.
async function parseBridgeResponse(res) {
    const body = await res.text();
    const trimmed = body.trim();
    if (trimmed.startsWith('{')) return JSON.parse(trimmed);
    let last = null;
    for (const line of trimmed.split('\n')) {
        if (line.startsWith('data:')) last = line.slice(5).trim();
    }
    return last ? JSON.parse(last) : null;
}

async function bridgePost(sessionId, payload) {
    const headers = {
        'content-type': 'application/json',
        'accept': 'application/json, text/event-stream'
    };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    const res = await fetch(BRIDGE_URL, {
        method: 'POST', headers, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS)
    });
    if (!res.ok) {
        // Surface the bridge's own error body -- a bare "bridge http 500" hid the real
        // diagnosis for hours (2026-08-05): "Already connected to a transport" = a dead
        // worker leaked the bridge's SINGLE session and every later connect 500s until
        // the user clicks Disconnect/Connect in the mcp-chrome extension popup.
        let detail = '';
        try { detail = (await res.text()).slice(0, 200); } catch (_) {}
        const wedged = detail.includes('Already connected to a transport');
        throw new Error(`bridge http ${res.status}${detail ? `: ${detail}` : ''}${wedged
            ? ' [BRIDGE WEDGED by a stale session -- click Disconnect then Connect in the mcp-chrome extension popup]' : ''}`);
    }
    return { json: await parseBridgeResponse(res), sessionId: res.headers.get('mcp-session-id') || sessionId };
}

function toolText(rpc) {
    const c = rpc && rpc.result && rpc.result.content;
    return (c && c[0] && c[0].text) || '';
}

// One browse at a time: chain every call onto this promise.
let _queue = Promise.resolve();

async function _browse(url, contentArgs) {
    let sid = null;
    let tabId = null;
    try {
        const init = await bridgePost(null, {
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'precrime-browse', version: '1.0' } }
        });
        sid = init.sessionId;
        _activeSid = sid;
        if (!sid) throw new Error('bridge gave no session id');
        await bridgePost(sid, { jsonrpc: '2.0', method: 'notifications/initialized' });
        // BACKGROUND TAB (2026-11-18). Every navigate used to ACTIVATE the tab and focus the
        // window, so each PRECRIME fetch yanked the cursor out of whatever the user was
        // typing -- and it navigated the user's ACTIVE tab, replacing their page. Now PRECRIME
        // opens its own window (background: true = never focused). The user's own tabs are
        // never touched.
        const navTo = async (args) => {
            const r = await bridgePost(sid, {
                jsonrpc: '2.0', id: 2, method: 'tools/call',
                params: { name: 'chrome_navigate', arguments: { ...args, url, background: true } }
            });
            if (r.json && r.json.error) throw new Error(`navigate: ${r.json.error.message}`);
            let info = {};
            try { info = JSON.parse(toolText(r.json)); } catch (_) { /* non-JSON reply: treat as failure below */ }
            if (info.success === false || (r.json && r.json.result && r.json.result.isError)) {
                throw new Error(`navigate: ${info.message || toolText(r.json).slice(0, 160) || 'failed'}`);
            }
            return info;
        };
        // OPEN, READ, CLOSE (2026-11-29). Reusing one tab leaked a new window every time the
        // reuse navigate failed, so Chrome filled with dozens of windows. Each fetch now opens
        // its own background window and the finally block closes it after the page is read.
        const info = await navTo({ newWindow: true });
        tabId = info.tabs && info.tabs[0] && info.tabs[0].tabId;
        if (!tabId) throw new Error('navigate: bridge did not return a tab id');
        // Give the page a moment to render before extracting text.
        await new Promise(r => setTimeout(r, 2000));
        const content = await bridgePost(sid, {
            jsonrpc: '2.0', id: 3, method: 'tools/call',
            params: { name: 'chrome_get_web_content', arguments: { ...(contentArgs || { textContent: true }), tabId, background: true } }
        });
        if (content.json && content.json.error) throw new Error(`get_content: ${content.json.error.message}`);
        // HTML mode (web search) needs the whole page to parse result links; text mode stays capped.
        const raw = toolText(content.json);
        const text = contentArgs && contentArgs.htmlContent ? raw : raw.slice(0, MAX_TEXT_CHARS);
        return { ok: true, url, text };
    } finally {
        // Close the tab this fetch opened (its window goes with it), success or failure.
        if (sid && tabId) {
            try {
                await bridgePost(sid, {
                    jsonrpc: '2.0', id: 4, method: 'tools/call',
                    params: { name: 'chrome_close_tabs', arguments: { tabIds: [tabId] } }
                });
            } catch (e) { console.error(`[browse] could not close tab ${tabId}: ${e.message}`); }
        }
        // Always release the bridge session so background workers can connect.
        if (sid) {
            try {
                await fetch(BRIDGE_URL, { method: 'DELETE', headers: { 'mcp-session-id': sid }, signal: AbortSignal.timeout(4000) });
            } catch (_) { /* best effort */ }
        }
        _activeSid = null;
    }
}

// RELEASE ON SHUTDOWN (2026-11-18). The bridge allows ONE connection and does NOT expire a
// dead one. If PRECRIME is closed mid-fetch, the session is never released and the bridge
// stays "Already connected" forever -- the next launch fails until the user clicks
// Disconnect/Connect in the extension. mcp_server calls this from its shutdown handler
// (SIGINT, and SIGHUP = the console window being closed on Windows).
let _activeSid = null;
async function releaseBridge() {
    const sid = _activeSid;
    _activeSid = null;
    if (!sid) return;
    try {
        await fetch(BRIDGE_URL, { method: 'DELETE', headers: { 'mcp-session-id': sid }, signal: AbortSignal.timeout(2000) });
    } catch (_) { /* best effort */ }
}

// Pacing wrapper: cooldown check -> jittered same-domain gap -> fetch -> block scan.
async function _pacedBrowse(url, contentArgs, enqueuedAt) {
    const domain = _domainOf(url);
    const st = _domainState.get(domain) || { lastHitAt: 0, coolUntil: 0 };
    _domainState.set(domain, st);
    if (Date.now() < st.coolUntil) {
        const min = Math.ceil((st.coolUntil - Date.now()) / 60000);
        return { ok: false, url, error: `"${domain}" triggered a bot-block earlier -- cooling down ${min} more min. Do NOT retry it now; move on to other work.` };
    }
    const gap = PACING_MS * (0.7 + Math.random() * 0.6);   // ±30% jitter
    const wait = st.lastHitAt + gap - Date.now();
    // QUEUE DEADLINE: the caller (a worker tool call) gives up at 60s. If this request
    // cannot start in time, refuse it now; running it anyway helps no one and makes
    // every later caller wait behind it.
    if (enqueuedAt && Date.now() - enqueuedAt + Math.max(0, wait) > QUEUE_WAIT_MAX_MS) {
        return { ok: false, url, error: 'browser queue busy (other workers are using Chrome) -- skip this lookup and work with what you have' };
    }
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    st.lastHitAt = Date.now();
    const r = await _browse(url, contentArgs);
    if (r.ok && BLOCK_RE.test(r.text)) {
        st.coolUntil = Date.now() + BLOCK_COOLDOWN_MS;
        console.error(`[browse] BOT-BLOCK detected on ${domain} -- cooling ${Math.round(BLOCK_COOLDOWN_MS / 60000)}min`);
        return { ok: false, url, error: `"${domain}" served a bot-block page -- domain cooling for ${Math.round(BLOCK_COOLDOWN_MS / 60000)}min. Do NOT retry it now; move on to other work.` };
    }
    return r;
}

// Public API. Never rejects: returns { ok:false, error } so the pipeline action
// can hand the model a plain, retryable message ("bridge busy / not running").
function browseUrl(url) {
    return browseUrlWith(url);
}

// WEB SEARCH THROUGH THE USER'S OWN CHROME (2026-10-22). Tavily credits are gone
// and will not be bought again -- it burned ~$20/hr. Searches now run as a DuckDuckGo
// HTML results page in the logged-in Chrome: zero credits, same queue, same per-domain
// pacing (browsePacingMs, +/-30% jitter) and same bot-block cooldown as every browse.
// DuckDuckGo, NOT Google: the html endpoint is JS-free and tolerant, and hammering
// Google from the user's real IP is how an account gets flagged.
// Returns hits in Tavily's result shape ({ url, title, content }) so every existing
// caller keeps working unchanged. Never rejects.
const SEARCH_URL = 'https://html.duckduckgo.com/html/?q=';
function _decode(s) {
    return String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"')
        .replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
}
function parseDdg(html, max) {
    let page = html;
    try { const j = JSON.parse(html); page = j.htmlContent || j.content || (j.data && j.data.htmlContent) || html; } catch (_) {}
    const hits = [];
    const blocks = String(page).split(/class="result results_links/).slice(1);
    for (const b of blocks) {
        if (hits.length >= max) break;
        const a = b.match(/class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
        if (!a) continue;
        let url = a[1];
        const m = url.match(/uddg=([^&]+)/);
        if (m) { try { url = decodeURIComponent(m[1]); } catch (_) { continue; } }
        if (url.startsWith('//')) url = 'https:' + url;
        if (/duckduckgo\.com\/y\.js|ad_provider|ad_domain/.test(url)) continue;   // sponsored
        const sn = b.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/);
        hits.push({ url, title: _decode(a[2]), content: _decode(sn ? sn[1] : '') });
    }
    return hits;
}
async function searchWeb(query, max) {
    const n = Math.min(10, Math.max(1, Number(max) || 5));
    const r = await browseUrlWith(SEARCH_URL + encodeURIComponent(String(query || '').toWellFormed()), { htmlContent: true });
    if (!r.ok) return { ok: false, query, error: r.error, results: [] };
    return { ok: true, query, results: parseDdg(r.text, n) };
}

// QUEUE DEADLINE (2026-11-27). Worker tool calls time out at 60s, but a request still sitting
// in this queue used to run anyway once its turn came: nobody was waiting for it, and every
// later caller waited behind it. Two drills searching the same paced domain snowballed into
// 60s timeouts on every call. A request that cannot START within QUEUE_WAIT_MAX_MS (its
// queue wait plus the pacing gap it still needs) is refused instead, so the queue only ever
// holds calls someone is still waiting on.
const QUEUE_WAIT_MAX_MS = 45000;   // queue wait + pacing wait; + a normal fetch stays under the 60s tool timeout
function browseUrlWith(url, contentArgs) {
    const enqueuedAt = Date.now();
    const run = _queue.then(() => {
        return _pacedBrowse(url, contentArgs, enqueuedAt);
    }).catch(e => ({
        ok: false, url,
        error: /ECONNREFUSED|fetch failed/i.test(e.message)
            ? 'mcp-chrome bridge not running (start Chrome with the mcp-chrome extension + mcp-chrome-bridge)'
            : /Already connected/i.test(e.message)
                ? 'bridge busy with a background chrome scrape -- retry in a moment'
                : e.message
    }));
    _queue = run.then(() => undefined, () => undefined);
    return run;
}

module.exports = { browseUrl, searchWeb, parseDdg, releaseBridge };
