@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" py -3.11 -m venv .venv || exit /b 1
.venv\Scripts\python.exe -m pip install --disable-pip-version-check -r requirements.txt || exit /b 1
if exist "data\oracle-cards.jsonl.gz" (
  .venv\Scripts\python.exe build_oracle_index.py || exit /b 1
) else (
  .venv\Scripts\python.exe update_oracle_data.py || exit /b 1
)
if exist "data\default-cards.jsonl.gz" (
  .venv\Scripts\python.exe build_printing_index.py || exit /b 1
) else (
  .venv\Scripts\python.exe update_printing_data.py || exit /b 1
)
echo Setup complete. Run server.bat and open http://127.0.0.1:8321
