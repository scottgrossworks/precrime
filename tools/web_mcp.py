"""
WEB -- stdio MCP server: web search and page reading through the user's own Chrome
(via the pipeline server's :5179 web_search and browse actions -> Chrome bridge :12306).
Zero paid search APIs. Registered as extension `web`.

  web_search  { query, max_results? }
  read_page   { url, query_hint?, mode? }
"""

import json
import os
import re
import sys
import time
import traceback
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

THIS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(THIS_DIR))

from web_trim import lean_from_page_text, pick_relevant_snippets, EMAIL_RE, PHONE_RE  # noqa: E402

CALL_LOG = THIS_DIR.parent / "logs" / "web_mcp.log"
_PRECRIME_CONFIG_PATH = THIS_DIR.parent / "precrime_config.json"


def _load_precrime_config() -> dict:
    try:
        with _PRECRIME_CONFIG_PATH.open("r", encoding="utf-8") as f:
            return json.load(f) or {}
    except Exception as e:
        sys.stderr.write(f"[web-mcp] precrime_config.json unreadable ({e}); defaults apply\n")
        return {}


_PC_CFG = _load_precrime_config()
_PIPELINE_PORT = int(os.environ.get("PRECRIME_PORT") or ((_PC_CFG.get("workers") or {}).get("port")) or 5179)
_PIPELINE_URL = f"http://127.0.0.1:{_PIPELINE_PORT}/mcp"
_TASK_ARGS = dict(x[2:].split("=", 1) for x in sys.argv[1:] if x.startswith("--") and "=" in x)
if _TASK_ARGS.get("scope") and _TASK_ARGS.get("task"):
    _PIPELINE_URL += f"?scope={_TASK_ARGS['scope']}&task={_TASK_ARGS['task']}"
_BROWSE_TIMEOUT_S = 120
_srv_down_until = 0.0


def _pipeline_rpc(arguments: dict, tag: str):
    """POST one pipeline action to the local server (which owns the Chrome bridge)."""
    global _srv_down_until
    if time.time() < _srv_down_until:
        return None
    payload = {
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": "pipeline", "arguments": arguments},
    }
    req = urllib.request.Request(
        _PIPELINE_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=_BROWSE_TIMEOUT_S) as res:
            rpc = json.loads(res.read().decode("utf-8"))
    except (urllib.error.URLError, OSError) as e:
        _srv_down_until = time.time() + 60
        log(f"{tag}: pipeline server unreachable ({e}) (60s backoff)")
        return None
    except Exception as e:
        log(f"{tag}: {e}")
        return None
    if not isinstance(rpc, dict) or rpc.get("error"):
        msg = (rpc.get("error") or {}).get("message", "bad response") if isinstance(rpc, dict) else "bad response"
        log(f"{tag}: {str(msg)[:160]}")
        return None
    try:
        return json.loads(rpc["result"]["content"][0]["text"])
    except Exception as e:
        log(f"{tag}: unparseable result ({e})")
        return None


def _browse_via_chrome(url: str):
    """Fetch a URL through the pipeline `browse` action (user's logged-in Chrome)."""
    inner = _pipeline_rpc({"action": "browse", "url": url}, "chrome-browse")
    if inner is None:
        return None
    if inner.get("skipped"):
        return inner
    text = inner.get("text") or ""
    if len(text.strip()) < 200:
        log(f"read_page: thin render ({len(text.strip())} chars) | {url[:120]}")
        return None
    return text


def _search_via_chrome(query: str, max_results: int):
    """Web search through the user's own Chrome (pipeline `web_search` -> DuckDuckGo HTML)."""
    inner = _pipeline_rpc({"action": "web_search", "query": query, "max_results": max_results}, "chrome-search")
    if inner is None:
        return None
    if inner.get("skipped"):
        return {"query": query, "skipped": True, "reason": inner.get("skipped"), "hits": [],
                "stats": {"source": "chrome_duckduckgo", "credits": 0, "hits": 0}}
    hits = []
    for r in (inner.get("results") or [])[:max_results]:
        content = r.get("content") or ""
        hits.append({
            "url": r.get("url"),
            "title": r.get("title"),
            "score": None,
            "snippet": pick_relevant_snippets(content, query),
            "emails": list(dict.fromkeys(EMAIL_RE.findall(content)))[:5],
            "phones": list(dict.fromkeys(PHONE_RE.findall(content)))[:3],
        })
    return {"query": query, "answer": None, "hits": hits,
            "stats": {"source": "chrome_duckduckgo", "credits": 0, "hits": len(hits)}}


def send(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def log(msg: str) -> None:
    sys.stderr.write(f"[web-mcp] {msg}\n")
    sys.stderr.flush()


def call_log(tool: str, payload: str, stats: dict) -> None:
    try:
        CALL_LOG.parent.mkdir(parents=True, exist_ok=True)
        ts = datetime.now().isoformat(timespec="seconds")
        raw = stats.get("raw_chars", 0)
        lean = stats.get("lean_chars", 0)
        ratio = stats.get("ratio", "n/a")
        savings = (1 - lean / raw) * 100 if raw else 0
        line = (
            f"{ts}  {tool:<16}  raw={raw:>6}  lean={lean:>6}  "
            f"ratio={ratio}  saved={savings:>5.1f}%  | {payload[:120]}\n"
        )
        with CALL_LOG.open("a", encoding="utf-8") as f:
            f.write(line)
    except Exception as e:
        log(f"call_log failed: {e}")


def _find_client_sources_worker() -> bool:
    return (os.environ.get("PRECRIME_TASK_TYPE") or "").strip() == "FIND_CLIENT_SOURCES"


_TASK_TYPE = (os.environ.get("PRECRIME_TASK_TYPE") or "").strip()
_SEARCH_CAP = {"DRILL_DOWN": 6, "DRILL_CONTAINER": 6, "LIST_RESEARCH": 15}.get(_TASK_TYPE, 10)
_EXTRACT_CAP = {"DRILL_DOWN": 4, "DRILL_CONTAINER": 4, "LIST_RESEARCH": 20}.get(_TASK_TYPE, 8)
_used = {"web_search": 0, "read_page": 0}
_IS_WORKER = bool(_TASK_TYPE or _TASK_ARGS.get("task") or os.environ.get("PRECRIME_TASK_ID"))


def _over_budget(name):
    cap = _SEARCH_CAP if name == "web_search" else _EXTRACT_CAP
    _used[name] += 1
    if _used[name] <= cap:
        return None
    log(f"budget: {name} #{_used[name]} refused (cap {cap} for {_TASK_TYPE or 'this task'})")
    return {"skipped": True, "reason": "research_budget_spent",
            "hint": f"This task's {cap} {name.split('_')[1]}es are used. Do not search again: "
                    + ("add every place you found with pipeline list_row, then complete_task, and stop." if _TASK_TYPE == "LIST_RESEARCH"
                       else "save every field you found with pipeline save, complete the task, and stop.")}


def ok(req_id, result):
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def err(req_id, code, message):
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def handle_initialize(req_id):
    return ok(
        req_id,
        {
            "protocolVersion": "2024-11-05",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "web", "version": "3.0.0"},
        },
    )


def handle_tools_list(req_id):
    return ok(
        req_id,
        {
            "tools": [
                {
                    "name": "web_search",
                    "description": (
                        "Web search through the user's own Chrome. Returns up to max_results "
                        "hits with relevance-scored snippets and any emails/phones written on "
                        "them. Default max_results=5."
                    ),
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "query": {"type": "string", "description": "Search query"},
                            "max_results": {"type": "number", "description": "Max hits to return. Default 5."},
                        },
                        "required": ["query"],
                    },
                },
                {
                    "name": "read_page",
                    "description": (
                        "Read one page through the user's own Chrome. Default mode='full' "
                        "returns cleaned page content, length-capped (structure preserved) "
                        "plus candidate hints (emails, phones, outbound URLs, headings). "
                        "mode='snippet' returns 5 relevance-scored sentences (~800 chars)."
                    ),
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "url": {"type": "string", "description": "URL to read"},
                            "mode": {
                                "type": "string",
                                "enum": ["full", "snippet"],
                                "description": "full (default): cleaned full content. snippet: 5 best sentences.",
                            },
                            "query_hint": {
                                "type": "string",
                                "description": "Used only in mode='snippet' to bias selection.",
                            },
                        },
                        "required": ["url"],
                    },
                },
            ]
        },
    )


def handle_tools_call(req_id, params):
    name = params.get("name")
    args = params.get("arguments") or {}

    try:
        if name in _used and _IS_WORKER:
            spent = _over_budget(name)
            if spent:
                return ok(req_id, {"content": [{"type": "text", "text": json.dumps(spent, separators=(",", ":"))}]})
        if name == "web_search":
            query = args.get("query")
            if not query:
                return err(req_id, -32602, "web_search requires 'query'")
            if re.search(r"\bc[a-z0-9]{20,}\b", query):
                log(f"search blocked: cuid-shaped token in query (db id, not a web term) | {query[:120]}")
                return ok(req_id, {"content": [{"type": "text", "text": json.dumps({
                    "skipped": True,
                    "reason": "query_contains_database_id",
                    "hint": "That token is a PRECRIME database id, not a searchable term. Look the record up via the pipeline (find/get_task), or search the client/event NAME instead.",
                }, ensure_ascii=False, separators=(",", ":"))}]})
            max_r = min(5, max(1, int(args.get("max_results", 5))))
            result = _search_via_chrome(query, max_r)
            if result is not None:
                call_log("chrome_search", query, result.get("stats", {}))
                return ok(req_id, {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False, separators=(",", ":"))}]})
            log(f"chrome-search unavailable | {query[:120]}")
            return ok(req_id, {"content": [{"type": "text", "text": json.dumps({
                "query": query, "hits": [], "skipped": True, "reason": "chrome_search_unavailable",
                "hint": "Search through Chrome failed (Chrome busy, closed or blocked). Try a different query or read a known page.",
            }, ensure_ascii=False, separators=(",", ":"))}]})

        if name == "read_page":
            url = args.get("url")
            if not url:
                return err(req_id, -32602, "read_page requires 'url'")
            if _find_client_sources_worker():
                log(f"read_page blocked for FIND_CLIENT_SOURCES (snippet-first) | {url[:120]}")
                return ok(req_id, {"content": [{"type": "text", "text": json.dumps({
                    "skipped": True,
                    "reason": "read_disabled_for_find_client_sources",
                    "hint": "FIND_CLIENT_SOURCES is snippet-first: use the search-result snippet as the summary.",
                    "url": url,
                }, ensure_ascii=False, separators=(",", ":"))}]})
            page_text = _browse_via_chrome(url)
            if isinstance(page_text, dict):
                log(f"read_page: page refused ({page_text.get('reason')}) | {url[:120]}")
                return ok(req_id, {"content": [{"type": "text", "text": json.dumps(page_text, ensure_ascii=False, separators=(",", ":"))}]})
            if page_text is None:
                log(f"read_page: Chrome could not read the page | {url[:120]}")
                return ok(req_id, {"content": [{"type": "text", "text": json.dumps({
                    "url": url, "skipped": True, "reason": "chrome_could_not_read_page",
                    "hint": "Chrome could not read this page (blocked, empty, or Chrome busy). Try another page.",
                }, ensure_ascii=False, separators=(",", ":"))}]})
            result = lean_from_page_text(
                url=url,
                content=page_text,
                query_hint=str(args.get("query_hint", "")),
                mode=str(args.get("mode", "full")),
            )
            call_log("chrome_read", url, result.get("stats", {}))
            return ok(req_id, {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False, separators=(",", ":"))}]})

        return err(req_id, -32601, f"Unknown tool: {name}")

    except Exception as exc:
        log(f"tool {name} failed: {exc}\n{traceback.format_exc()}")
        return err(req_id, -32603, f"{name} error: {exc}")


def handle_request(req: dict):
    method = req.get("method")
    req_id = req.get("id")
    params = req.get("params") or {}

    if method == "initialize":
        return handle_initialize(req_id)
    if method == "tools/list":
        return handle_tools_list(req_id)
    if method == "tools/call":
        return handle_tools_call(req_id, params)
    if method == "notifications/initialized":
        return None
    if method == "prompts/list":
        return ok(req_id, {"prompts": []})
    if method == "resources/list":
        return ok(req_id, {"resources": []})

    return err(req_id, -32601, f"Method not found: {method}")


def main():
    log(f"starting (stdio JSON-RPC, Chrome-only web search & page reads via :{_PIPELINE_PORT})")
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            log(f"parse error: {e} / line={line[:120]}")
            continue

        response = handle_request(req)
        if response is not None:
            send(response)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        log("shutting down")
