@echo off
rem Optional local query embedding service (HuggingFace CPU).
rem Put a model at <repo>\models\Qwen3-Embedding-0.6B (or set XIKE_RUNTIME_DIR) and install torch/transformers.
setlocal
set "ROOT=%~dp0.."
cd /d "%ROOT%"
set "XIKE_RUNTIME_DIR=%ROOT%"
"%ROOT%\venv\Scripts\python.exe" -m uvicorn services.t5_emb_server:app --host 127.0.0.1 --port 8010
