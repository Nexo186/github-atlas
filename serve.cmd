@echo off
setlocal
cd /d "%~dp0"
set PORT=8787

where py >nul 2>nul
if %errorlevel%==0 (
  set "PYCMD=py -3"
) else (
  where python >nul 2>nul
  if %errorlevel%==0 (
    set "PYCMD=python"
  ) else (
    echo Python was not found. Install Python, or serve this folder with any static server.
    pause
    exit /b 1
  )
)

echo Serving %cd% on http://localhost:%PORT%/
start "GitHub Atlas server" cmd /k %PYCMD% -m http.server %PORT%
timeout /t 2 >nul
start "" "http://localhost:%PORT%/index.html"
