@echo off
title Rex Web Gateway
cd /d "%~dp0backend"

:loop
echo [%date% %time%] Starting Rex Web Gateway...
python server.py
echo [%date% %time%] Gateway exited (code %errorlevel%). Restarting in 3s... (Ctrl+C to quit)
timeout /t 3 /nobreak >nul
goto loop
