@echo off
rem Double-click: turn on every printer's smart plug and wait until the printers answer.
rem Works without the Pi, the bridge or the internet (only this PC on the printers' network).
cd /d "%~dp0.."
if not exist ".venv\Scripts\python.exe" (
  echo The bridge is not installed in %CD% yet. Run windows\install-bridge-autostart-windows.ps1 first.
  pause
  exit /b 1
)
".venv\Scripts\python.exe" -m quickprint_bridge.power on all --wait
pause
