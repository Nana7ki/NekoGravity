@echo off
setlocal
cd /d "%~dp0" || exit /b 1
python -B -X utf8 -m nekogravity.cli dashboard
if errorlevel 1 goto failed
exit /b 0
:failed
pause
exit /b 1
