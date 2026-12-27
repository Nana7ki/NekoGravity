@echo off
setlocal
cd /d "%~dp0" || exit /b 1
chcp 65001 >nul
python -B -X utf8 -m nekogravity.cli install-plugin --dry-run || goto failed
choice /C YN /N /M "以上为预览。确认仅安装 NekoGravity 插件？[Y/N] "
if errorlevel 2 exit /b 0
python -B -X utf8 -m nekogravity.cli install-plugin
if errorlevel 1 goto failed
exit /b 0
:failed
pause
exit /b 1
