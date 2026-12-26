@echo off
rem Windows reference launcher for the gateway. Run from repo root or scripts/.
rem It expects a venv at <repo>\venv and optional token.txt at <repo>\token.txt (never commit token.txt).
setlocal
set "ROOT=%~dp0.."
cd /d "%ROOT%"
if not defined XIKE_TOKEN if exist "%ROOT%\token.txt" set /p XIKE_TOKEN=<"%ROOT%\token.txt"
if not defined XIKE_TOKEN (
  echo XIKE_TOKEN is not set. Set it in the environment or create token.txt next to this scripts folder.
  exit /b 1
)
set "XIKE_KB_DIR=%ROOT%\kb"
rem Default: pure local BM25. Set these to 1 after starting the optional local services.
set "XIKE_ENABLE_EMB=0"
set "XIKE_ENABLE_RER=0"
rem Local services (when enabled):
rem set "XIKE_EMB_MODE=local"
rem set "XIKE_EMB_URL=http://127.0.0.1:8010"
rem set "XIKE_RER_MODE=local"
rem set "XIKE_RER_URL=http://127.0.0.1:8004"
rem Stale filter is off by default; configure a list before enabling:
rem set "XIKE_STALE_FILTER_MODE=enforce"
rem set "XIKE_STALE_FILTER_PATH=%ROOT%\kb_filters\stale-v1.json"
if not exist "%ROOT%\logs" mkdir "%ROOT%\logs"
"%ROOT%\venv\Scripts\python.exe" -m uvicorn gateway.app:app --host 127.0.0.1 --port 8000 >> "%ROOT%\logs\gateway.out.log" 2>> "%ROOT%\logs\gateway.err.log"
