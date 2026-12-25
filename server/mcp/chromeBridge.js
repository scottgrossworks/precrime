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

const { execFile } = require('child_process');

const BRIDGE_URL = 'http://127.0.0.1:12306/mcp';
const BRIDGE_TIMEOUT_MS = 25000;
const MAX_TEXT_CHARS = 9000;   // lean: cap page text like tavily_lean does

// PERSISTENT MINIMIZED WORKER WINDOW (2026-12-14). Opening and closing `newWindow: true`
// on every fetch flashed a 1280x720 Chrome window in the center of the user's screen
// every few seconds. PRECRIME now keeps ONE dedicated 420x300 worker window anchored by
// ANCHOR_URL, parks its restore position in the upper-right corner and minimizes it
// (SW_SHOWMINNOACTIVE, zero focus steal), and opens/closes background tabs inside it.
const MCP_PORT = (() => {
    try { return Number(process.env.PRECRIME_PORT) || (require('./runtime').PRECRIME_CONFIG.workers && require('./runtime').PRECRIME_CONFIG.workers.port) || 5179; }
    catch (_) { return 5179; }
})();
// Use `localhost` (not `127.0.0.1`): mcp-chrome's chrome_navigate builds a match pattern
// with `www.` + hostname, which Chrome rejects for numeric IPv4 addresses (`www.127.0.0.1`).
const ANCHOR_URL = `http://localhost:${MCP_PORT}/worker?precrime_worker=1`;
const WORKER_WIN_WIDTH = 420;
const WORKER_WIN_HEIGHT = 300;
let _workerWindowId = null;
let _anchorTabId = null;

const PS_WIN32_HELPER = `
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class PrecrimeWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);

    public static List<long> GetChromeWindows(out List<string> titles) {
        var list = new List<long>();
        var tlist = new List<string>();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            var cls = new StringBuilder(64);
            GetClassName(hWnd, cls, 64);
            if (cls.ToString() != "Chrome_WidgetWin_1") return true;
            var sb = new StringBuilder(256);
            GetWindowText(hWnd, sb, 256);
            var title = sb.ToString();
            if (title.Length == 0) return true;
            list.Add(hWnd.ToInt64());
            tlist.Add(title);
            return true;
        }, IntPtr.Zero);
        titles = tlist;
        return list;
    }

    public static bool ParkAndMinimize(long hwndVal) {
        IntPtr hWnd = new IntPtr(hwndVal);
        if (!IsIconic(hWnd)) {
            int screenW = GetSystemMetrics(0);
            int w = ${WORKER_WIN_WIDTH};
            int h = ${WORKER_WIN_HEIGHT};
            int x = Math.Max(0, screenW - w - 16);
            int y = 16;
            SetWindowPos(hWnd, IntPtr.Zero, x, y, w, h, 0x0014);
            ShowWindow(hWnd, 7);
        }
        return IsIconic(hWnd);
    }
}
"@
`;

function _runPsJson(body) {
    if (process.platform !== 'win32') return Promise.resolve(null);
    return new Promise((resolve) => {
        execFile(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', PS_WIN32_HELPER + '\n' + body],
            { encoding: 'utf8', timeout: 6000, windowsHide: true },
            (err, stdout) => {
                if (err || !stdout || !stdout.trim()) return resolve(null);
                try { resolve(JSON.parse(stdout.trim())); } catch (_) { resolve(null); }
            }
        );
    });
}

async function _listChromeHwnds() {
    const res = await _runPsJson(`
$titles = $null
$ids = [PrecrimeWin32]::GetChromeWindows([ref]$titles)
$out = @()
for ($i = 0; $i -lt $ids.Count; $i++) {
    $h = [IntPtr]::new($ids[$i])
    $out += @{ hwnd = $ids[$i]; title = $titles[$i]; iconic = [PrecrimeWin32]::IsIconic($h) }
}
$out | ConvertTo-Json -Compress
`);
    if (!res) return [];
    return Array.isArray(res) ? res : [res];
}

async function _parkAndMinimizeHwnd(hwnd) {
    if (!hwnd) return;
    await _runPsJson(`[PrecrimeWin32]::ParkAndMinimize(${Number(hwnd)}) | ConvertTo-Json -Compress`);
}

async function _parkWorkerWindowByTitle() {
    const wins = await _listChromeHwnds();
    const hit = wins.find(w => /PRECRIME Background Browser|precrime_worker|Example Domain/i.test(w.title || ''));
    if (hit && !hit.iconic) await _parkAndMinimizeHwnd(hit.hwnd);
}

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
const SOCIAL_PACING_DOMAINS = new Set(['reddit.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com', 'linkedin.com', 'nextdoor.com']);
const SEARCH_PACING_MS = 6000;   // polite ~4.2-7.8s jitter for DuckDuckGo HTML (5x faster than 30s social pacing)
const SITE_PACING_MS   = 3000;   // polite ~2.1-3.9s jitter for ordinary org/facility websites
const BLOCK_COOLDOWN_MS = 45 * 60 * 1000;
const BLOCK_RE = /blocked by network security|verify (that )?you are (a )?human|are you a robot|unusual traffic from your|attention required.{0,40}cloudflare|access to this page has been denied/i;
const _domainState = new Map();   // registrable domain -> { lastHitAt, coolUntil }

function _pacingForDomain(domain) {
    if (SOCIAL_PACING_DOMAINS.has(domain)) return PACING_MS;       // full 30s anti-bot pacing for social platforms
    if (domain === 'duckduckgo.com') return Math.min(PACING_MS, SEARCH_PACING_MS);
    return Math.min(PACING_MS, SITE_PACING_MS);
}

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

async function _ensureWorkerWindow(sid, navTo) {
    if (_workerWindowId) return _workerWindowId;
    try {
        const wtRes = await bridgePost(sid, {
            jsonrpc: '2.0', id: 90, method: 'tools/call',
            params: { name: 'get_windows_and_tabs', arguments: {} }
        });
        const wt = JSON.parse(toolText(wtRes.json) || '{}');
        for (const w of (wt.windows || [])) {
            const hit = (w.tabs || []).find(t => String(t.url || '').includes('precrime_worker=1'));
            if (hit) {
                _workerWindowId = w.windowId;
                _anchorTabId = hit.tabId;
                const stale = (w.tabs || []).map(t => t.tabId).filter(id => id && id !== _anchorTabId);
                if (stale.length) {
                    await bridgePost(sid, {
                        jsonrpc: '2.0', id: 91, method: 'tools/call',
                        params: { name: 'chrome_close_tabs', arguments: { tabIds: stale } }
                    }).catch(() => {});
                }
                await _parkWorkerWindowByTitle();
                return _workerWindowId;
            }
        }
    } catch (_) { /* fall through to create */ }

    const beforeWins = await _listChromeHwnds();
    const beforeSet = new Set(beforeWins.map(w => w.hwnd));
    const info = await navTo({
        url: ANCHOR_URL,
        newWindow: true,
        width: WORKER_WIN_WIDTH,
        height: WORKER_WIN_HEIGHT
    });
    _workerWindowId = info.windowId;
    _anchorTabId = info.tabId || (info.tabs && info.tabs[0] && info.tabs[0].tabId) || null;
    if (!_workerWindowId) throw new Error('navigate: could not create worker window');

    const afterWins = await _listChromeHwnds();
    const created = afterWins.find(w => !beforeSet.has(w.hwnd))
        || afterWins.find(w => /PRECRIME Background Browser|precrime_worker|Example Domain/i.test(w.title || ''));
    if (created) await _parkAndMinimizeHwnd(created.hwnd);
    return _workerWindowId;
}

async function _browse(url, contentArgs) {
    let sid = null;
    let tabId = null;
    let ownedTab = false;
    try {
        const init = await bridgePost(null, {
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'precrime-browse', version: '1.0' } }
        });
        sid = init.sessionId;
        _activeSid = sid;
        if (!sid) throw new Error('bridge gave no session id');
        await bridgePost(sid, { jsonrpc: '2.0', method: 'notifications/initialized' });
        const navTo = async (args) => {
            const r = await bridgePost(sid, {
                jsonrpc: '2.0', id: 2, method: 'tools/call',
                params: { name: 'chrome_navigate', arguments: { url, ...args, background: true } }
            });
            if (r.json && r.json.error) throw new Error(`navigate: ${r.json.error.message}`);
            let info = {};
            try { info = JSON.parse(toolText(r.json)); } catch (_) { /* non-JSON reply: treat as failure below */ }
            if (info.success === false || (r.json && r.json.result && r.json.result.isError)) {
                throw new Error(`navigate: ${info.message || toolText(r.json).slice(0, 160) || 'failed'}`);
            }
            return info;
        };
        // Open a background tab inside ONE persistent minimized PRECRIME worker window.
        // Never touches the user's own tabs/windows, and never flashes windows on screen.
        let winId = await _ensureWorkerWindow(sid, navTo);
        let info;
        try {
            info = await navTo({ windowId: winId });
        } catch (e) {
            if (/no window with id|window.*not found/i.test(e.message)) {
                _workerWindowId = null;
                _anchorTabId = null;
                winId = await _ensureWorkerWindow(sid, navTo);
                info = await navTo({ windowId: winId });
            } else {
                throw e;
            }
        }
        tabId = info.tabId || (info.tabs && info.tabs[0] && info.tabs[0].tabId);
        if (!tabId) throw new Error('navigate: bridge did not return a tab id');
        ownedTab = info.message !== 'Activated existing tab' && tabId !== _anchorTabId;
        // Give the page a moment to render (JS-free DuckDuckGo HTML needs less wait than full JS sites).
        await new Promise(r => setTimeout(r, contentArgs && contentArgs.htmlContent ? 800 : 1500));
        const content = await bridgePost(sid, {
            jsonrpc: '2.0', id: 3, method: 'tools/call',
            params: { name: 'chrome_get_web_content', arguments: { ...(contentArgs || { textContent: true }), tabId, background: true } }
        });
        if (content.json && content.json.error) throw new Error(`get_content: ${content.json.error.message}`);
        const raw = toolText(content.json);
        if ((content.json && content.json.result && content.json.result.isError) || /^Error fetching web content:/i.test(raw) || /Frame with ID 0 is showing error page/i.test(raw)) {
            throw new Error(raw || 'chrome_get_web_content returned an error page');
        }
        const text = contentArgs && contentArgs.htmlContent ? raw : raw.slice(0, MAX_TEXT_CHARS);
        return { ok: true, url, text };
    } finally {
        // Close ONLY the background fetch tab we created; keep _anchorTabId alive so the
        // minimized worker window stays open and never flashes, and never close a user tab.
        if (sid && tabId && ownedTab) {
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
    if (sid) {
        try {
            await fetch(BRIDGE_URL, { method: 'DELETE', headers: { 'mcp-session-id': sid }, signal: AbortSignal.timeout(2000) });
        } catch (_) { /* best effort */ }
    }
    // Close our dedicated background anchor tab/window on shutdown so it doesn't linger in Chrome.
    if (!_anchorTabId && !_workerWindowId) return;
    let closeSid = null;
    try {
        const init = await bridgePost(null, {
            jsonrpc: '2.0', id: 95, method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'precrime-shutdown', version: '1.0' } }
        });
        closeSid = init.sessionId;
        if (closeSid) {
            await bridgePost(closeSid, { jsonrpc: '2.0', method: 'notifications/initialized' });
            const wtRes = await bridgePost(closeSid, {
                jsonrpc: '2.0', id: 96, method: 'tools/call',
                params: { name: 'get_windows_and_tabs', arguments: {} }
            });
            const wt = JSON.parse(toolText(wtRes.json) || '{}');
            const toClose = [];
            for (const w of (wt.windows || [])) {
                const tabs = w.tabs || [];
                const hasAnchor = tabs.some(t => String(t.url || '').includes('precrime_worker=1') || (w.windowId && w.windowId === _workerWindowId));
                if (hasAnchor) {
                    for (const t of tabs) if (t.tabId) toClose.push(t.tabId);
                }
            }
            if (!toClose.length && _anchorTabId) toClose.push(_anchorTabId);
            if (toClose.length) {
                await bridgePost(closeSid, {
                    jsonrpc: '2.0', id: 97, method: 'tools/call',
                    params: { name: 'chrome_close_tabs', arguments: { tabIds: toClose } }
                });
            }
        }
    } catch (_) { /* best effort */ } finally {
        _workerWindowId = null;
        _anchorTabId = null;
        if (closeSid) {
            try { await fetch(BRIDGE_URL, { method: 'DELETE', headers: { 'mcp-session-id': closeSid }, signal: AbortSignal.timeout(1500) }); } catch (_) {}
        }
    }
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
    const gap = _pacingForDomain(domain) * (0.7 + Math.random() * 0.6);   // ±30% jitter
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
