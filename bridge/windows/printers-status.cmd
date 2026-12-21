@echo off
rem Double-click: show each printer's smart plug (on/off, watts) and whether the printer answers.
cd /d "%~dp0.."
".venv\Scripts\python.exe" -m quickprint_bridge.power status
pause
