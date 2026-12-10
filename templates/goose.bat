@echo off
setlocal
cd /d "%~dp0"

:: ============================================================================
:: PRECRIME launcher (Goose). Required order:
::   1. Validate precrime_config.json exists and parses.
::   2. Lift PRECRIME_* + API keys into env via bootstrap_config.js.
::   3. Parse args -> mode + DB name. Verify DB file exists.
::   4. Verify the chosen LLM provider has its key. Verify Tavily key.
::   5. Run setup.bat (npm install + prisma generate). Idempotent.
::   6. (removed) Config is read in-memory at MCP startup from VALUE_PROP.md.
::   7. Render goose user config + patch GOOSE.md project root.
::   8. Launch goose.
:: ============================================================================

:: --- 1. precrime_config.json gate ---
if not exist "%~dp0precrime_config.json" (
  echo.
  echo  precrime_config.json not found at: %~dp0precrime_config.json
  echo  Copy precrime_config.sample.json to precrime_config.json and fill it in.
  echo.
  pause
  exit /b 1
)

:: --- 2. bootstrap env from precrime_config.json ---
:: Emits: PRECRIME_DEPLOYMENT_NAME, PRECRIME_DATABASE_FILE, PRECRIME_DEFAULT_MODE,
::        PRECRIME_LLM_PROVIDER, PRECRIME_LLM_MODEL, PRECRIME_LLM_BASE_URL,
::        OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY, TAVILY_API_KEY
::        (each only when non-empty in the config).
for /f "usebackq delims=" %%v in (`node "%~dp0scripts\bootstrap_config.js"`) do %%v
if errorlevel 1 (
  echo.
  echo  bootstrap_config.js failed. Check precrime_config.json is valid JSON.
  pause
  exit /b 1
)

:: --- 3. Args -> mode + objective + DB ---
:: Usage:  goose.bat                                 -> interactive (hybrid), default DB
::         goose.bat --headless                      -> headless (marketplace), default DB
::         goose.bat --headless --outreach           -> headless outreach (Gmail required)
::         goose.bat --headless --hybrid mydb        -> headless hybrid with custom DB
::         goose.bat --interactive --marketplace     -> interactive marketplace-only
::         goose.bat mydb                            -> interactive (hybrid) with custom DB
::
:: Mode    : --headless | --interactive
:: Objective : --marketplace | --outreach | --hybrid
:: Defaults: headless => marketplace; interactive => hybrid.
set "PRECRIME_MODE=interactive"
set "PRECRIME_OBJECTIVE="
set "DBARG="

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--headless" (
  set "PRECRIME_MODE=headless"
  shift
  goto :parse_args
)
if /i "%~1"=="--interactive" (
  set "PRECRIME_MODE=interactive"
  shift
  goto :parse_args
)
if /i "%~1"=="--marketplace" (
  set "PRECRIME_OBJECTIVE=marketplace"
  shift
  goto :parse_args
)
if /i "%~1"=="--outreach" (
  set "PRECRIME_OBJECTIVE=outreach"
  shift
  goto :parse_args
)
if /i "%~1"=="--hybrid" (
  set "PRECRIME_OBJECTIVE=hybrid"
  shift
  goto :parse_args
)
set "DBARG=%~1"
shift
goto :parse_args
:args_done

:: Apply objective defaults (headless => marketplace, interactive => hybrid).
if "%PRECRIME_OBJECTIVE%"=="" (
  if /i "%PRECRIME_MODE%"=="headless" (
    set "PRECRIME_OBJECTIVE=marketplace"
  ) else (
    set "PRECRIME_OBJECTIVE=hybrid"
  )
)

:: DB selection -- precrime_config.json "databaseFile" is the SINGLE knob
:: (emitted as PRECRIME_DATABASE_FILE by bootstrap_config.js above). Change that
:: one line + restart to switch DBs. CLI arg overrides for one run. Value may be
:: relative to this folder (data\myproject.sqlite) or absolute (C:\...\leedz.sqlite).
if not "%DBARG%"=="" ( set "DBSPEC=%DBARG%" ) else ( set "DBSPEC=%PRECRIME_DATABASE_FILE%" )
if "%DBSPEC%"=="" set "DBSPEC=data\myproject.sqlite"
set "DBSPEC=%DBSPEC:/=\%"
if not "%DBSPEC:~-7%"==".sqlite" set "DBSPEC=%DBSPEC%.sqlite"
:: Resolve DBSPEC -> absolute DBPATH: absolute as-is; contains "\" relative to here;
:: bare name under data\.
set "DBPATH="
if "%DBSPEC:~1,1%"==":"  set "DBPATH=%DBSPEC%"
if "%DBSPEC:~0,2%"=="\\" set "DBPATH=%DBSPEC%"
set "DBNOBS=%DBSPEC:\=%"
if not defined DBPATH if "%DBNOBS%"=="%DBSPEC%" set "DBPATH=%~dp0data\%DBSPEC%"
if not defined DBPATH set "DBPATH=%~dp0%DBSPEC%"

if "%DBPATH%"=="" (
  echo.
  echo  FATAL: Could not resolve database path.
  echo  Set "databaseFile" in precrime_config.json, e.g.:
  echo    "databaseFile": "data/myproject.sqlite"
  echo.
  pause
  exit /b 1
)
if not exist "%DBPATH%" (
  echo.
  echo  Database not found: %DBPATH%
  echo  Set "databaseFile" in precrime_config.json, or pass a name/path arg, then retry.
  echo.
  pause
  exit /b 1
)

:: Set DATABASE_URL absolute (Prisma resolves relative paths from CWD).
:: Inherited by the goose-spawned MCP server.
set "DATABASE_URL=file:%DBPATH%"

:: Ensure goose is on PATH (default install location from download_cli.ps1).
set "PATH=%USERPROFILE%\.local\bin;%PATH%"

:: --- 4. API key validation tied to the chosen LLM provider ---
:: Provider comes from precrime_config.json llm.provider via PRECRIME_LLM_PROVIDER.
:: Each provider needs its own key emitted into env by bootstrap_config.js.
set "LLM_PROVIDER=%PRECRIME_LLM_PROVIDER%"
if "%LLM_PROVIDER%"=="" set "LLM_PROVIDER=openai"

if /i "%LLM_PROVIDER%"=="openai" (
  if "%OPENAI_API_KEY%"=="" (
    echo.
    echo  llm.provider=openai but apiKeys.openai is empty in precrime_config.json.
    echo  Edit: %~dp0precrime_config.json
    echo.
    pause & exit /b 1
  )
) else if /i "%LLM_PROVIDER%"=="anthropic" (
  if "%ANTHROPIC_API_KEY%"=="" (
    echo.
    echo  llm.provider=anthropic but apiKeys.anthropic is empty in precrime_config.json.
    echo  Edit: %~dp0precrime_config.json
    echo.
    pause & exit /b 1
  )
) else if /i "%LLM_PROVIDER%"=="openrouter" (
  if "%OPENROUTER_API_KEY%"=="" (
    echo.
    echo  llm.provider=openrouter but apiKeys.openrouter is empty in precrime_config.json.
    echo  Edit: %~dp0precrime_config.json
    echo.
    pause & exit /b 1
  )
) else (
  echo.
  echo  Unknown llm.provider="%LLM_PROVIDER%" in precrime_config.json.
  echo  Expected one of: openai, anthropic, openrouter.
  echo.
  pause & exit /b 1
)

:: --- Preflight (2026-11-18). Tavily is gone: search + page fetch run through the user's
:: own Chrome (:12306), outreach through Gmail (:7000). Check them NOW and stop loudly --
:: not two hours into a run that quietly produces nothing.
node "%~dp0scripts\preflight.js"
if errorlevel 1 (
  pause & exit /b 1
)

:: GOOSE_MODEL precedence: pre-set env wins > PRECRIME_LLM_MODEL > hardcoded default.
if "%GOOSE_MODEL%"=="" if not "%PRECRIME_LLM_MODEL%"=="" set "GOOSE_MODEL=%PRECRIME_LLM_MODEL%"
if "%GOOSE_MODEL%"=="" set "GOOSE_MODEL=google/gemini-3-flash-preview"

:: Preflight: confirm goose binary is on PATH.
where goose >nul 2>&1
if errorlevel 1 (
  echo.
  echo  goose not found on PATH.
  echo  Install: iwr -useb https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1 ^| iex
  echo.
  pause
  exit /b 1
)

echo.
echo  Pre-Crime (Goose)  -  Provider: %LLM_PROVIDER%  Model: %GOOSE_MODEL%
echo  Database: %DBPATH%
echo.

:: Stop a prior PRECRIME MCP server + any orphaned workers to release the Prisma
:: DLL lock. Match COMMAND LINE, never image name -- a blanket `taskkill /IM
:: node.exe` / `claude.exe` would crash the user's interactive Claude Code session
:: (Claude Code runs as node/claude too). PATH-SCOPED to THIS deployment
:: (2026-08-03): the old loose '*mcp_gmail.js*'/'*mcp_server.js*' patterns
:: matched the INVOICER's Gmail MCP + Claude Desktop MCP too, so every PRECRIME
:: launch silently killed the Leedz extension's :7000 Gmail server.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -in 'node.exe','claude.exe','goose.exe') -and $_.CommandLine -and ($_.CommandLine -like '*%~dp0server\mcp\mcp_server.js*' -or $_.CommandLine -like '*%~dp0server\mcp\mcp_gmail.js*' -or (($_.CommandLine -like '*--print*' -or $_.CommandLine -like '*--no-session*') -and $_.CommandLine -like '*precrime*')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul

:: --- 5. Build-artifact guard (npm install + prisma generate are DEPLOY steps in deploy.js;
:: the launcher only VERIFIES the tree is ready, it does not build). Missing client =>
:: deploy or unzip is incomplete; say how to finish and stop (no slow build at launch).
if not exist "%~dp0server\node_modules\@prisma\client\index.js" (
  echo.
  echo  Prisma client missing -- deploy incomplete.
  echo  Run:  setup.bat      ^(or re-run deploy.js on the build machine^)
  echo.
  pause
  exit /b 1
)

:: --- 6. (Config sync removed) ---
:: VALUE_PROP.md identity + precrime_config.json runtime config are read into an
:: in-memory struct by the MCP server at startup. No DB Config table to sync.
:: Edit DOCS\VALUE_PROP.md or precrime_config.json and restart to change config.

:: --- 7. Render goose user config + GOOSE.md from templates ---
:: Goose reads %APPDATA%\Block\goose\config\config.yaml. Regenerated every launch
:: so the project always owns its config (stale config can pin to a different project).
set "GOOSE_CFG_DIR=%APPDATA%\Block\goose\config"
set "GOOSE_CFG=%GOOSE_CFG_DIR%\config.yaml"
set "GOOSE_TPL=%~dp0goose_config.template.yaml"
if not exist "%GOOSE_TPL%" (
  echo.
  echo  goose_config.template.yaml not found at: %GOOSE_TPL%
  echo  Restore it from PRECRIME/templates or git.
  pause & exit /b 1
)
set "PROJECT_ROOT=%~dp0"
if "%PROJECT_ROOT:~-1%"=="\" set "PROJECT_ROOT=%PROJECT_ROOT:~0,-1%"
if not exist "%GOOSE_CFG_DIR%" mkdir "%GOOSE_CFG_DIR%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$tpl = Get-Content -Raw -Encoding UTF8 -LiteralPath $env:GOOSE_TPL; $out = $tpl.Replace('__PROJECT_ROOT__', $env:PROJECT_ROOT).Replace('__GOOSE_MODEL__', $env:GOOSE_MODEL); [System.IO.File]::WriteAllText($env:GOOSE_CFG, $out, [System.Text.UTF8Encoding]::new($false))"
if errorlevel 1 (
  echo  Failed to write goose config: %GOOSE_CFG%
  pause & exit /b 1
)

set "GOOSE_MD=%~dp0GOOSE.md"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$f = Get-Content -Raw -Encoding UTF8 -LiteralPath $env:GOOSE_MD; $out = $f.Replace('__PROJECT_ROOT__', $env:PROJECT_ROOT); [System.IO.File]::WriteAllText($env:GOOSE_MD, $out, [System.Text.UTF8Encoding]::new($false))"
if errorlevel 1 (
  echo  Failed to patch GOOSE.md
  pause & exit /b 1
)

:: --- 7b. Start the MCP server (HTTP transport on :5179) ---
:: The goose 'precrime' extension is streamable_http -> http://127.0.0.1:5179/mcp,
:: so the server MUST already be listening before goose launches, or the extension
:: fails to initialize and goose runs with NO precrime tools. (Mirrors precrime.bat.)
:: FIRST kill any stale server/worker from a prior run (parity with precrime.bat --
:: goose.bat historically lacked this, so a relaunch could bind-fail against a stale
:: server running OLD code, or goose could point at a dead :5179 -> "Transport send
:: error"). Match COMMAND LINE only, never bare image names: interactive goose
:: sessions and the user's Claude Code (also node.exe) must survive. PATH-SCOPED
:: to THIS deployment (2026-08-03) so the INVOICER's mcp_gmail.js/mcp_server.js
:: survive a PRECRIME launch; worker recipes are matched by their precrime-*.yaml
:: temp-file names.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -in 'node.exe','goose.exe') -and $_.CommandLine -and ($_.CommandLine -like '*%~dp0server\mcp\mcp_server.js*' -or $_.CommandLine -like '*%~dp0server\mcp\mcp_gmail.js*' -or $_.CommandLine -like '*--recipe*precrime-*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul
:: Worker binary MUST be the absolute goose.exe path. The conductor spawns
:: `<bin> run --instructions <skill>` via cmd.exe; bare `goose` would resolve to
:: THIS goose.bat (same name, CWD searched before PATH) and recurse into the
:: launcher, which then treats the .md skill path as a DB arg and dies with
:: "Database not found: ...md.sqlite". Setting the full .exe path bypasses that.
set "PRECRIME_WORKER_BIN=%USERPROFILE%\.local\bin\goose.exe"
set "PRECRIME_WORKER_ARGS=run"
set "PRECRIME_WORKER_INST_FLAG=--instructions"
:: Name each worker's goose session precrime-<TYPE>-<taskId> so token-report.js can attribute
:: tokens + cost per task type from goose's sessions.db. goose only; claude workers ignore it.
set "PRECRIME_WORKER_NAME_FLAG=--name"
:: TOKEN ECONOMY: scope each spawned goose worker via a per-task RECIPE (conductor.js
:: buildWorkerRecipe). The recipe names extensions CORRECTLY (precrime / tavily / precrime-rss),
:: lists ONLY the ones the task type needs, and points precrime at ...?scope=<type> so the server
:: serves a PRUNED pipeline schema. This REPLACES the old --no-profile ad-hoc path, which let
:: goose derive names from the URL/command (precrime -> "localhost_5179_mcp", tavily -> "python")
:: and orphaned every worker with "tool not found" -> 0 hot leedz. Empty/0/false = OFF (plain
:: --instructions + full profile). goose only; claude workers ignore it.
set "PRECRIME_GOOSE_EXT_SCOPE=1"
:: Start in its OWN window (NOT /B). /B shares goose's console, and the conductor's
:: log writes collide with goose's interactive TUI -> goose's stdout handle goes bad
:: and it dies with "The parameter is incorrect. (os error 87)". A separate window
:: keeps the conductor logs visible AND leaves goose sole owner of its console.
start "PreCrime MCP (conductor)" node "%~dp0server\mcp\mcp_server.js"
:: Poll until :5179 is listening (up to 10s) instead of a fixed sleep.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=[DateTime]::Now.AddSeconds(10);while([DateTime]::Now -lt $d){if(Get-NetTCPConnection -LocalPort 5179 -EA SilentlyContinue){break};Start-Sleep -Milliseconds 500}"

:: --- 8. Launch goose ---
:: Trigger text encodes BOTH mode and objective so init-wizard.md can detect
:: them without depending on env-variable inheritance into the goose process.
:: PRECRIME_OBJECTIVE is also exported (env) for any tool that prefers env over
:: prompt parsing.
:: Headless orchestrator system prompt: seed the queue, then STOP -- the Node conductor
:: owns all dispatch. Interactive sets its own prompt at :menu below.
set "PRECRIME_SYS=You are the Pre-Crime orchestrator on Goose. Do NOT read files first, do NOT print a menu, do NOT explain. ON THE FIRST TURN ONLY: your first tool call is mandatory and is the only thing you do -- call precrime__pipeline with action=plan_tasks mode=workflow objective=%PRECRIME_OBJECTIVE%, and when it returns reply with exactly one line: Queue seeded -- conductor running; call status for a summary. Then STOP. The line 'Queue seeded...' is the reply to the SEEDING turn only -- NEVER say it on any later turn. ON EVERY LATER TURN: when the user asks for status, results, progress, a report, or a summary, call precrime__pipeline action=status report=true -- the tool result IS the finished report text; output it EXACTLY as returned, adding nothing, never summarizing, and never answer a status request from memory or with the Queue-seeded line. Never call claim_task, never dispatch worker skills, never poll or loop -- the Node conductor owns all dispatch from here."

:: Headless: no menu, run straight through.
if /i "%PRECRIME_MODE%"=="headless" (
  set "GOOSE_TRIGGER=headless precrime objective=%PRECRIME_OBJECTIVE% (database: %DBPATH%)"
  goto :launch
)

:: Interactive (2026-11-27): the launcher prints the status report (hot leedz, unfinished
:: work, pipeline counts) WITHOUT being asked, then offers two commands: [1] run the
:: workflow, [Q] quit. Anything else the user types opens the goose chat with that text as
:: the first message. The chat stays interactive the whole session; "quit" inside it, or
:: leaving goose, shuts down the scheduler, every worker and the MCP server.
:menu
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $b = @{ jsonrpc='2.0'; id=1; method='tools/call'; params=@{ name='pipeline'; arguments=@{ action='status'; report=$true } } } | ConvertTo-Json -Depth 8; try { $w = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:5179/mcp' -Method Post -ContentType 'application/json' -Body $b -TimeoutSec 30; $j = [System.Text.Encoding]::UTF8.GetString($w.RawContentStream.ToArray()) | ConvertFrom-Json; Write-Host $j.result.content[0].text } catch { Write-Host ('  WARN: status unavailable: ' + $_.Exception.Message) }"
echo.
echo   ============================================================
echo      PRE-CRIME   --   objective: %PRECRIME_OBJECTIVE%
echo      [1]  RUN WORKFLOW     [Q]  QUIT
echo      or type any question or request to start chatting
echo   ============================================================
:: Read the line in PowerShell, not set /p: free text with & | > " would break cmd parsing.
:: Writes the choice (1/Q/CHAT) and the goose trigger text to %TEMP%.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$t = (Read-Host '   >').Trim() -replace [char]34,''; $c = 'CHAT'; if ($t -eq '1') { $c = '1'; $t = 'The launcher has started the workflow. Reply with exactly one line: Workflow running -- ask for status anytime.' } elseif ($t -match '^(q|quit|exit)$') { $c = 'Q' } elseif ($t -eq '') { $c = 'EMPTY' }; Set-Content -Path (Join-Path $env:TEMP 'precrime_choice.txt') -Value $c; [System.IO.File]::WriteAllText((Join-Path $env:TEMP 'precrime_trigger.txt'), $t, [System.Text.UTF8Encoding]::new($false))"
set "PRECRIME_CHOICE=EMPTY"
if exist "%TEMP%\precrime_choice.txt" set /p PRECRIME_CHOICE=<"%TEMP%\precrime_choice.txt"
if /i "%PRECRIME_CHOICE%"=="Q" goto :quit
if /i "%PRECRIME_CHOICE%"=="EMPTY" goto :menu
if /i "%PRECRIME_CHOICE%"=="1" (
  set "PRECRIME_TARGET_HOT=1"
  set "PRECRIME_PLAN_MODE=workflow"
  call :arm_conductor
)
set "PRECRIME_SYS=You are PRE-CRIME, an interactive assistant on Goose for the business described in DOCS/VALUE_PROP.md. The user already saw the status report (hot leedz, unfinished work, counts) printed by the launcher. This OVERRIDES any routing in GOOSE.md or init-wizard.md: never read init-wizard.md, never call start_session, never claim worker tasks such as DRILL_DOWN, DRILL_CONTAINER or SCRAPE_SOURCE, never dispatch worker skills, never poll or loop. The Node scheduler does all background work. COMMANDS: (a) RUN THE WORKFLOW -- run, start, continue the workflow, fill the queue, keep working, or a goal (a bare number or ALL): call precrime__pipeline action=plan_tasks mode=workflow with targetHot=<N> for a number, targetHot=0 for ALL or continuous, targetHot=1 when no goal was stated; then confirm in one line that the workflow is running. Say that line ONLY after a plan_tasks call. (b) QUIT -- quit, exit, shut down, stop everything: call precrime__pipeline action=shutdown, then reply exactly: Scheduler and workers stopped. Type exit to leave goose. (c) PAUSE or RESUME: action=pause minutes=N or action=resume, one-line confirm. (d) STATUS, progress, report, summary, hot leedz count: call precrime__pipeline action=status report=true and output the tool result EXACTLY, adding nothing, never from memory, never action=work_status. SHOW ALL OUTREACH ROWS (or more rows, rows 9 and up): the same call plus outreachAll=true, output EXACTLY. (e) REVIEW HOT LEEDZ one by one: call precrime__pipeline action=plan_tasks mode=hot_only EXACTLY ONCE, then action=claim_task role=interactive-orchestrator with types listing only SHOW_HOT_LEEDZ, read skills/show-hot-leedz.md with the developer shell and follow it against the claimed task id; if no task is claimed reply exactly: No hot leedz to present. (f) DRAFT or SAMPLE outreach for rows of a table: ONE call precrime__pipeline action=enqueue type=DRAFT_OUTREACH bookingIds=<the row numbers exactly as the user said them, e.g. [1,2,3] or [1-8]> (add preview=true for a sample). The server maps row numbers to the table it last printed. NEVER search for the rows yourself and never substitute other bookings. Show the tool result EXACTLY as returned, every email. MARK SENT by row: action=mark_sent clientIds=<the row numbers>. (g) PAST-CLIENT SEARCH (search the DB for clients who..., who hired me in <month>, any criteria): call precrime__find action=bookings filters={status:booked, plus monthIn:[11,12] for months, startDateGte and startDateLte as YYYY-MM-DD for a year or range, search:<word> for a word}. The server returns a NUMBERED table: show it EXACTLY, every row. Next rows: the SAME search plus the offset the table names. Drafting or marking rows of that table works by row number as in (f). (h) LOOK AT A PAGE the user names (Facebook, Instagram, any site): precrime__pipeline action=browse url=<url> force=true; it uses the user's own logged-in Chrome. (j) TODAY'S PLAN, the strategy, what are you looking for, what are you doing today: call precrime__pipeline action=plan and output the tool result EXACTLY, adding nothing. (i) A post where someone asks for an event service but no contact is visible: precrime__pipeline action=signal url=<post url> note=<the verbatim ask>; one-line confirm. EVERYTHING ELSE, including general questions unrelated to the business, is normal conversation: answer it directly and briefly. Terse output, no narration."
goto :launch

:quit
echo   Shutting down: scheduler, workers, MCP server...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$b = @{ jsonrpc='2.0'; id=1; method='tools/call'; params=@{ name='pipeline'; arguments=@{ action='shutdown' } } } | ConvertTo-Json -Depth 8; try { Invoke-RestMethod -Uri 'http://127.0.0.1:5179/mcp' -Method Post -ContentType 'application/json' -Body $b -TimeoutSec 15 | Out-Null } catch {}"
timeout /t 2 /nobreak >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -in 'node.exe','goose.exe') -and $_.CommandLine -and ($_.CommandLine -like '*%~dp0server\mcp\mcp_server.js*' -or $_.CommandLine -like '*--recipe*precrime-*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo   Stopped.
exit /b 0

:: Deterministically POST plan_tasks(%PRECRIME_PLAN_MODE%) to the already-listening MCP server
:: (:5179) so the conductor is primed regardless of what the orchestrator model does. This is
:: the one critical call the cheap model kept getting wrong (improvising start_session, then
:: stalling); the launcher owns it now. Failure is non-fatal (WARN) -- goose still launches.
:arm_conductor
powershell -NoProfile -ExecutionPolicy Bypass -Command "$a = @{ action='plan_tasks'; mode=$env:PRECRIME_PLAN_MODE; objective=$env:PRECRIME_OBJECTIVE }; $th = 0; [void][int]::TryParse($env:PRECRIME_TARGET_HOT, [ref]$th); if ($th -gt 0) { $a.targetHot = $th }; $b = @{ jsonrpc='2.0'; id=1; method='tools/call'; params=@{ name='pipeline'; arguments=$a } } | ConvertTo-Json -Depth 8; try { Invoke-RestMethod -Uri 'http://127.0.0.1:5179/mcp' -Method Post -ContentType 'application/json' -Body $b -TimeoutSec 240 | Out-Null; $goal = ''; if ($th -gt 0) { $goal = ' (goal: ' + $th + ' new hot leedz, then auto-stop)' }; Write-Host ('  Conductor primed: plan_tasks ' + $env:PRECRIME_PLAN_MODE + $goal + '.') } catch { Write-Host ('  WARN: could not prime conductor via MCP: ' + $_.Exception.Message) }"
:: Print TODAY'S PLAN deterministically (2026-12-10): the plan is the session's strategy and the
:: user must see it every run, word for word. Never left to the chat model, which summarizes.
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $b = @{ jsonrpc='2.0'; id=1; method='tools/call'; params=@{ name='pipeline'; arguments=@{ action='plan' } } } | ConvertTo-Json -Depth 8; try { $w = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:5179/mcp' -Method Post -ContentType 'application/json' -Body $b -TimeoutSec 30; $j = [System.Text.Encoding]::UTF8.GetString($w.RawContentStream.ToArray()) | ConvertFrom-Json; Write-Host ''; Write-Host $j.result.content[0].text; Write-Host '' } catch { Write-Host ('  WARN: plan unavailable: ' + $_.Exception.Message) }"
exit /b

:launch
echo  Mode: %PRECRIME_MODE%   Objective: %PRECRIME_OBJECTIVE%
if /i "%PRECRIME_MODE%"=="headless" (
  "%USERPROFILE%\.local\bin\goose.exe" run --system "%PRECRIME_SYS%" -t "%GOOSE_TRIGGER%" -s
  goto :eof
)
:: Interactive: the trigger is the user's own typed text (or the workflow line), read from
:: the temp file by PowerShell so no cmd parsing ever touches it.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$t = [System.IO.File]::ReadAllText((Join-Path $env:TEMP 'precrime_trigger.txt')); & (Join-Path $env:USERPROFILE '.local\bin\goose.exe') run --system $env:PRECRIME_SYS -t $t -s"
:: Leaving goose = quit: stop the scheduler, the workers and the server.
goto :quit
