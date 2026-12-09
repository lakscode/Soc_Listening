# Creates the virtual environment on first run, then starts REstack Social Listening.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Test-Path ".venv")) {
    python -m venv .venv
    .\.venv\Scripts\python -m pip install -q -r requirements.txt
}
if (-not (Test-Path ".env")) { Copy-Item .env.example .env }
.\.venv\Scripts\python run.py
