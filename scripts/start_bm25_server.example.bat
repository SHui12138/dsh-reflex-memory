@echo off
rem Optional standalone BM25 HTTP service for XIKE_BM25_MODE=http.
rem XIKE_BM25_API_KEY is REQUIRED; the service refuses protected endpoints without it.
setlocal
set "ROOT=%~dp0.."
cd /d "%ROOT%"
if not defined XIKE_BM25_API_KEY (
  echo XIKE_BM25_API_KEY is required. Set it in the environment first.
  exit /b 1
)
set "XIKE_BM25_INDEX=%ROOT%\kb\bm25\index.pkl"
"%ROOT%\venv\Scripts\python.exe" -m uvicorn services.bm25_server:app --host 127.0.0.1 --port 8020
