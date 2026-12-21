@echo off
setlocal EnableExtensions
:: ============================================================================
:: deploy.bat -- overlay the newest dist\precrime-deploy-*.zip onto ANY target
:: deployment directory without deleting its data\, logs\, or config files.
::
:: Usage:
::   deploy.bat <targetDir> [<continuityDir>]
:: Example:
::   deploy.bat C:\Users\Scott\Desktop\WKG\TDS\precrime C:\Users\Scott\Desktop\WKG\TDS\TMP
:: ============================================================================

set "SRC=%~dp0"
if "%SRC:~-1%"=="\" set "SRC=%SRC:~0,-1%"
set "TARGET=%~1"
set "TMPD=%~2"

if "%TARGET%"=="" (
  echo Usage: deploy.bat ^<targetDir^> [^<continuityDir^>]
  exit /b 1
)

echo.
echo  ============================================================
echo     PRE-CRIME DEPLOY   dist zip -^> %TARGET%
echo  ============================================================

:: ---- 1. Newest build zip ---------------------------------------------------
set "ZIP="
for /f "delims=" %%Z in ('dir /b /o-d "%SRC%\dist\precrime-deploy-*.zip" 2^>nul') do if not defined ZIP set "ZIP=%SRC%\dist\%%Z"
if not defined ZIP (
  echo   ERROR: no %SRC%\dist\precrime-deploy-*.zip -- run build.bat first.
  exit /b 1
)
echo   Zip: %ZIP%

:: ---- 2. Stop processes holding THIS target deployment only -----------------
echo   Stopping precrime processes holding %TARGET% ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process | Where-Object { ($_.Name -in 'node.exe','goose.exe') -and $_.CommandLine -and ($_.CommandLine -like '*%TARGET%\server\mcp\mcp_server.js*' -or $_.CommandLine -like '*%TARGET%\server\mcp\mcp_gmail.js*' -or $_.CommandLine -like '*--recipe*precrime-*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

:: ---- 3. Extract + overlay (preserves data\, logs\, user configs) -----------
set "STAGE=%TEMP%\precrime_deploy_stage"
if exist "%STAGE%" rmdir /s /q "%STAGE%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%ZIP%' -DestinationPath '%STAGE%' -Force"
if not exist "%STAGE%\precrime\" (
  echo   ERROR: zip did not contain a precrime\ folder.
  exit /b 1
)
if not exist "%TARGET%" mkdir "%TARGET%"
robocopy "%STAGE%\precrime" "%TARGET%" /E /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 (
  echo   ERROR: robocopy failed copying the build onto %TARGET%.
  exit /b 1
)
rmdir /s /q "%STAGE%" 2>nul
echo   Build overlaid onto %TARGET%

:: ---- 4. Optional continuity restore ----------------------------------------
if not "%TMPD%"=="" (
  if exist "%TMPD%\BLACKLIST.md"         copy /y "%TMPD%\BLACKLIST.md"  "%TARGET%\DOCS\" >nul
  if exist "%TMPD%\VALUE_PROP.md"        copy /y "%TMPD%\VALUE_PROP.md" "%TARGET%\DOCS\" >nul
  if exist "%TMPD%\precrime_config.json" copy /y "%TMPD%\precrime_config.json" "%TARGET%\" >nul
  if exist "%TMPD%\sources\" (
    if not exist "%TARGET%\data\sources\" mkdir "%TARGET%\data\sources"
    copy /y "%TMPD%\sources\*" "%TARGET%\data\sources\" >nul
  )
  echo   Continuity restored from %TMPD%
)

echo   DEPLOY COMPLETE. Launch with: %TARGET%\goose.bat
exit /b 0
