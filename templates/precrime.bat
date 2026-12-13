@echo off
setlocal
cd /d "%~dp0"

:: ============================================================================
:: PRECRIME launcher (Claude). goose.bat on the user's Claude SUBSCRIPTION instead of
:: OpenRouter. Same steps, menu, prompts and shutdown as goose.bat; the only difference
:: is who runs the chat and the workers (claude CLI, logged in to the subscription).
:: Keep the two files in step: a change to one belongs in the other.
::   1. Validate precrime_config.json exists and parses.
::   2. Lift PRECRIME_* + API keys into env via bootstrap_config.js.
::   3. Parse args -> mode + DB name. Verify DB file exists.
::   4. Preflight (Chrome :12306, Gmail :7000). Verify claude CLI.
::   5. Verify the build (Prisma client).
::   6. Write the orchestrator's MCP config (same servers as the goose profile).
::   7. Start the MCP server, show status + menu.
::   8. Launch claude.
:: The MCP server's own LLM calls (judge, drafts, factlets) still use precrime_config.json
:: llm.* (OpenRouter); only the chat and the workers move to the subscription.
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
for /f "usebackq delims=" %%v in (`node "%~dp0scripts\bootstrap_config.js"`) do %%v
if errorlevel 1 (
  echo.
  echo  bootstrap_config.js failed. Check precrime_config.json is valid JSON.
  pause
  exit /b 1
)
:: SUBSCRIPTION, never API billing: the claude CLI bills an API key whenever one is in env.
set "ANTHROPIC_API_KEY="

:: --- 3. Args -> mode + objective + DB (same flags as goose.bat) ---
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

if "%PRECRIME_OBJECTIVE%"=="" (
  if /i "%PRECRIME_MODE%"=="headless" (
    set "PRECRIME_OBJECTIVE=marketplace"
  ) else (
    set "PRECRIME_OBJECTIVE=hybrid"
  )
)

if not "%DBARG%"=="" ( set "DBSPEC=%DBARG%" ) else ( set "DBSPEC=%PRECRIME_DATABASE_FILE%" )
if "%DBSPEC%"=="" set "DBSPEC=data\myproject.sqlite"
set "DBSPEC=%DBSPEC:/=\%"
if not "%DBSPEC:~-7%"==".sqlite" set "DBSPEC=%DBSPEC%.sqlite"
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
set "DATABASE_URL=file:%DBPATH%"

:: --- 4. Preflight: Chrome (:12306) + Gmail (:7000), same check as goose.bat ---
node "%~dp0scripts\preflight.js"
if errorlevel 1 (
  pause & exit /b 1
)

where claude >nul 2>&1
if errorlevel 1 (
  echo.
  echo  claude CLI not found on PATH.
  echo  Install: npm install -g @anthropic-ai/claude-code   then run: claude   and log in.
  echo.
  pause
  exit /b 1
)

:: Models: aliases, so the subscription's current Sonnet / Haiku are used without edits here.
if "%PRECRIME_CLAUDE_MODEL%"=="" set "PRECRIME_CLAUDE_MODEL=sonnet"
if "%PRECRIME_CLAUDE_WORKER_MODEL%"=="" set "PRECRIME_CLAUDE_WORKER_MODEL=haiku"

echo.
echo  Pre-Crime (Claude subscription)  -  Model: %PRECRIME_CLAUDE_MODEL%  Workers: %PRECRIME_CLAUDE_WORKER_MODEL%
echo  Database: %DBPATH%
echo.

:: Stop a prior PRECRIME MCP server + orphaned workers (goose or claude) of THIS deployment.
:: Match COMMAND LINE, never image name: the user's own Claude Code must survive.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -in 'node.exe','claude.exe','goose.exe') -and $_.CommandLine -and ($_.CommandLine -like '*%~dp0server\mcp\mcp_server.js*' -or $_.CommandLine -like '*%~dp0server\mcp\mcp_gmail.js*' -or $_.CommandLine -like '*--recipe*precrime-*' -or (($_.CommandLine -like '*--print*' -or $_.CommandLine -like '*--no-session*') -and $_.CommandLine -like '*precrime*')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
timeout /t 1 /nobreak >nul

:: --- 5. Build-artifact guard ---
if not exist "%~dp0server\node_modules\@prisma\client\index.js" (
  echo.
  echo  Prisma client missing -- deploy incomplete.
  echo  Run:  setup.bat      ^(or re-run deploy.js on the build machine^)
  echo.
  pause
  exit /b 1
)

:: --- 6. Orchestrator MCP servers: the SAME set the goose profile loads (precrime,
:: precrime-rss, gmail, tavily). --strict-mcp-config ignores .mcp.json and the user's own
:: Claude MCP servers, so the chat sees exactly what goose's chat sees.
set "PROJECT_ROOT=%~dp0"
if "%PROJECT_ROOT:~-1%"=="\" set "PROJECT_ROOT=%PROJECT_ROOT:~0,-1%"
set "PRECRIME_MCP_CFG=%TEMP%\precrime_orchestrator.mcp.json"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$r = $env:PROJECT_ROOT; $c = @{ mcpServers = [ordered]@{ precrime = @{ type='http'; url='http://127.0.0.1:5179/mcp' }; 'precrime-rss' = @{ command='node'; args=@(Join-Path $r 'rss\rss-scorer-mcp\index.js') }; gmail = @{ command='node'; args=@(Join-Path $r 'server\mcp\mcp_gmail.js') }; tavily = @{ command='python'; args=@(Join-Path $r 'tools\tavily_lean_mcp.py') } } }; [System.IO.File]::WriteAllText($env:PRECRIME_MCP_CFG, ($c | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))"
if errorlevel 1 (
  echo  Failed to write the MCP config: %PRECRIME_MCP_CFG%
  pause & exit /b 1
)

:: --- 7. Start the MCP server (HTTP :5179) in its OWN window ---
:: Workers: one-shot claude --print on the subscription. PRECRIME_WORKER_MCP_CONFIG=1 makes the
:: conductor hand each worker a per-task MCP config with the scoped precrime URL and only the
:: servers its task needs: the claude equivalent of goose.bat's per-task recipe.
set "PRECRIME_WORKER_BIN=claude"
:: --setting-sources project: skip the user's own Claude settings, so his personal plugins
:: (context7, github, ...) never load into a worker. Login is unaffected.
set "PRECRIME_WORKER_ARGS=--dangerously-skip-permissions --print --model %PRECRIME_CLAUDE_WORKER_MODEL% --setting-sources project"
set "PRECRIME_WORKER_INST_FLAG=NONE"
set "PRECRIME_WORKER_MCP_CONFIG=1"
start "PreCrime MCP (conductor)" node "%~dp0server\mcp\mcp_server.js"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=[DateTime]::Now.AddSeconds(10);while([DateTime]::Now -lt $d){if(Get-NetTCPConnection -LocalPort 5179 -EA SilentlyContinue){break};Start-Sleep -Milliseconds 500}"

:: --- 8. Launch claude. Prompts are goose.bat's, word for word, with Claude's tool names. ---
set "PRECRIME_SYS=You are the Pre-Crime orchestrator on Claude. Do NOT read files first, do NOT print a menu, do NOT explain. ON THE FIRST TURN ONLY: your first tool call is mandatory and is the only thing you do -- call mcp__precrime__pipeline with action=plan_tasks mode=workflow objective=%PRECRIME_OBJECTIVE%, and when it returns reply with exactly one line: Queue seeded -- conductor running; call status for a summary. Then STOP. The line 'Queue seeded...' is the reply to the SEEDING turn only -- NEVER say it on any later turn. ON EVERY LATER TURN: when the user asks for status, results, progress, a report, or a summary, call mcp__precrime__pipeline action=status report=true -- the tool result IS the finished report text; output it EXACTLY as returned, adding nothing, never summarizing, and never answer a status request from memory or with the Queue-seeded line. Never call claim_task, never dispatch worker skills, never poll or loop -- the Node conductor owns all dispatch from here."

if /i "%PRECRIME_MODE%"=="headless" (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "[System.IO.File]::WriteAllText((Join-Path $env:TEMP 'precrime_trigger.txt'), ('headless precrime objective=' + $env:PRECRIME_OBJECTIVE + ' (database: ' + $env:DBPATH + ')'), [System.Text.UTF8Encoding]::new($false))"
  goto :launch
)

:menu
echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $b = @{ jsonrpc='2.0'; id=1; method='tools/call'; params=@{ name='pipeline'; arguments=@{ action='status'; report=$true } } } | ConvertTo-Json -Depth 8; try { $w = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:5179/mcp' -Method Post -ContentType 'application/json' -Body $b -TimeoutSec 30; $j = [System.Text.Encoding]::UTF8.GetString($w.RawContentStream.ToArray()) | ConvertFrom-Json; Write-Host $j.result.content[0].text } catch { Write-Host ('  WARN: status unavailable: ' + $_.Exception.Message) }"
echo.
echo   ============================================================
echo      PRE-CRIME   --   objective: %PRECRIME_OBJECTIVE%
echo      [1]  RUN WORKFLOW     [Q]  QUIT
echo      or type any question or request to start chatting
echo   ============================================================
powershell -NoProfile -ExecutionPolicy Bypass -Command "$t = (Read-Host '   >').Trim() -replace [char]34,''; $c = 'CHAT'; if ($t -eq '1') { $c = '1'; $t = 'The launcher has started the workflow. Reply with exactly one line: Workflow running -- ask for status anytime.' } elseif ($t -match '^(q|quit|exit)$') { $c = 'Q' } elseif ($t -eq '') { $c = 'EMPTY' }; Set-Content -Path (Join-Path $env:TEMP 'precrime_choice.txt') -Value $c; [System.IO.File]::WriteAllText((Join-Path $env:TEMP 'precrime_trigger.txt'), $t, [System.Text.UTF8Encoding]::new($false))"
set "PRECRIME_CHOICE=EMPTY"
if exist "%TEMP%\precrime_choice.txt" set /p PRECRIME_CHOICE=<"%TEMP%\precrime_choice.txt"
if /i "%PRECRIME_CHOICE%"=="Q" goto :quit
if /i "%PRECRIME_CHOICE%"=="EMPTY" goto :menu
if /i "%PRECRIME_CHOICE%"=="1" (
  set "PRECRIME_TARGET_HOT=0"
  set "PRECRIME_PLAN_MODE=workflow"
  call :arm_conductor
)
set "PRECRIME_SYS=You are PRE-CRIME, an interactive assistant on Claude for the business described in DOCS/VALUE_PROP.md. The user already saw the status report (hot leedz, unfinished work, counts) printed by the launcher. This OVERRIDES any routing in CLAUDE.md, GOOSE.md or init-wizard.md: never read init-wizard.md, never call start_session, never claim worker tasks such as DRILL_DOWN, DRILL_CONTAINER or SCRAPE_SOURCE, never dispatch worker skills, never poll or loop. The Node scheduler does all background work. COMMANDS: (a) RUN THE WORKFLOW -- run, start, continue the workflow, fill the queue, keep working, or a goal (a bare number or ALL): call mcp__precrime__pipeline action=plan_tasks mode=workflow with targetHot=<N> for a number, targetHot=0 for ALL or continuous, targetHot=0 when no number was stated (no number = run until the user says pause); then confirm in one line that the workflow is running. Say that line ONLY after a plan_tasks call. (b) QUIT -- quit, exit, shut down, stop everything: call mcp__precrime__pipeline action=shutdown, then reply exactly: Scheduler and workers stopped. Type /exit to leave Claude. (c) PAUSE or RESUME: action=pause minutes=N or action=resume, one-line confirm. (d) STATUS, progress, report, summary, hot leedz count: call mcp__precrime__pipeline action=status report=true and output the tool result EXACTLY, adding nothing, never from memory, never action=work_status. SHOW ALL OUTREACH ROWS (or more rows, rows 9 and up): the same call plus outreachAll=true, output EXACTLY. (e) REVIEW HOT LEEDZ one by one: call mcp__precrime__pipeline action=plan_tasks mode=hot_only EXACTLY ONCE, then action=claim_task role=interactive-orchestrator with types listing only SHOW_HOT_LEEDZ, read skills/show-hot-leedz.md and follow it against the claimed task id; if no task is claimed reply exactly: No hot leedz to present. (f) DRAFT or SAMPLE outreach for rows of a table: ONE call mcp__precrime__pipeline action=enqueue type=DRAFT_OUTREACH bookingIds=<the row numbers exactly as the user said them, e.g. [1,2,3] or [1-8]> (add preview=true for a sample). The server maps row numbers to the table it last printed. NEVER search for the rows yourself and never substitute other bookings. Show the tool result EXACTLY as returned, every email. MARK SENT by row: action=mark_sent clientIds=<the row numbers>. (g) PAST-CLIENT SEARCH (search the DB for clients who..., who hired me in <month>, any criteria): call mcp__precrime__find action=bookings filters={status:booked, plus monthIn:[11,12] for months, startDateGte and startDateLte as YYYY-MM-DD for a year or range, search:<word> for a word}. The server returns a NUMBERED table: show it EXACTLY, every row. Next rows: the SAME search plus the offset the table names. Drafting or marking rows of that table works by row number as in (f). (h) LOOK AT A PAGE the user names (Facebook, Instagram, any site): mcp__precrime__pipeline action=browse url=<url> force=true; it uses the user's own logged-in Chrome. (j) SHOW THE PLAN, the plan, TODAY'S PLAN, the strategy, what are you looking for, what are you doing today: call precrime__pipeline action=plan (NEVER plan_tasks, NEVER status). THE FULL PLAN, plan --verbose, the reasoning, the brainstorm: call precrime__pipeline action=plan verbose=true. REPLAN, make a new plan: call precrime__pipeline action=plan replan=true. The plan prints itself on the user's screen: add nothing after it. (k) DRAFT REBOOKINGS, the REBOOK list: ONE call precrime__pipeline action=enqueue type=DRAFT_OUTREACH rebookings=true. (l) IGNORE / NEVER SHOW <name> AGAIN, or the user says a CLIENT is not interested, will never hire them, is not a buyer: ONE call precrime__pipeline action=ignore term=<that client's company, else the person's name, exactly as shown>; it is remembered for good and every leed of that client goes cold. SKIP / DEMOTE / DISMISS ONE LEED (only that event): ONE call precrime__pipeline action=dismiss_booking bookingId=<id>. Repeat the server's reply word for word, never add to it. (i) A post where someone asks for an event service but no contact is visible: mcp__precrime__pipeline action=signal url=<post url> note=<the verbatim ask>; one-line confirm. EVERYTHING ELSE, including general questions unrelated to the business, is normal conversation: answer it directly and briefly. Terse output, no narration."
goto :launch

:quit
echo   Shutting down: scheduler, workers, MCP server...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$b = @{ jsonrpc='2.0'; id=1; method='tools/call'; params=@{ name='pipeline'; arguments=@{ action='shutdown' } } } | ConvertTo-Json -Depth 8; try { Invoke-RestMethod -Uri 'http://127.0.0.1:5179/mcp' -Method Post -ContentType 'application/json' -Body $b -TimeoutSec 15 | Out-Null } catch {}"
timeout /t 2 /nobreak >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -in 'node.exe','claude.exe','goose.exe') -and $_.CommandLine -and ($_.CommandLine -like '*%~dp0server\mcp\mcp_server.js*' -or (($_.CommandLine -like '*--print*') -and $_.CommandLine -like '*precrime*')) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
echo   Stopped.
exit /b 0

:arm_conductor
powershell -NoProfile -ExecutionPolicy Bypass -Command "$a = @{ action='plan_tasks'; mode=$env:PRECRIME_PLAN_MODE; objective=$env:PRECRIME_OBJECTIVE }; $th = 0; [void][int]::TryParse($env:PRECRIME_TARGET_HOT, [ref]$th); if ($th -gt 0) { $a.targetHot = $th }; $b = @{ jsonrpc='2.0'; id=1; method='tools/call'; params=@{ name='pipeline'; arguments=$a } } | ConvertTo-Json -Depth 8; try { Invoke-RestMethod -Uri 'http://127.0.0.1:5179/mcp' -Method Post -ContentType 'application/json' -Body $b -TimeoutSec 240 | Out-Null; $goal = ''; if ($th -gt 0) { $goal = ' (goal: ' + $th + ' new hot leedz, then auto-stop)' }; Write-Host ('  Conductor primed: plan_tasks ' + $env:PRECRIME_PLAN_MODE + $goal + '.') } catch { Write-Host ('  WARN: could not prime conductor via MCP: ' + $_.Exception.Message) }"
exit /b

:launch
echo  Mode: %PRECRIME_MODE%   Objective: %PRECRIME_OBJECTIVE%
:: Launched through PowerShell (claude.ps1): the prompts hold < > that cmd would read as
:: redirection, and the user's typed text must never pass through cmd parsing.
powershell -NoProfile -ExecutionPolicy Bypass -Command "$t = [System.IO.File]::ReadAllText((Join-Path $env:TEMP 'precrime_trigger.txt')); & claude --dangerously-skip-permissions --model $env:PRECRIME_CLAUDE_MODEL --setting-sources project --strict-mcp-config --mcp-config $env:PRECRIME_MCP_CFG --append-system-prompt $env:PRECRIME_SYS $t"
:: Leaving claude = quit: stop the scheduler, the workers and the server.
goto :quit
