@echo off
chcp 936 >nul
title 3D Christmas Tree - Local Preview
cd /d "%~dp0"

set "PORT=8080"
set "PY="
where python >nul 2>nul && python -c "import sys" >nul 2>nul && set "PY=python"
if not defined PY where py >nul 2>nul && py -c "import sys" >nul 2>nul && set "PY=py"
if not defined PY goto nopython

cls
echo.
echo   ==================================================
echo.
echo      3D 粒子圣诞树  -  本地预览
echo.
echo      地址： http://localhost:%PORT%/
echo.
echo      浏览器一般会自动打开。
echo      如果没打开，就手动在地址栏输入上面这个地址。
echo.
echo      停止： 关掉这个黑窗口，或者按 Ctrl + C
echo.
echo   ==================================================
echo.

start "" "http://localhost:%PORT%/"
%PY% -m http.server %PORT% --bind 127.0.0.1

echo.
echo   预览已停止。按任意键关闭窗口。
pause >nul
exit /b 0

:nopython
cls
echo.
echo   [!] 没有找到 Python，无法启动本地服务器。
echo.
echo   最好的办法：直接把这个项目发布到 GitHub Pages，
echo   然后用在线地址看，根本不需要本地服务器。
echo.
echo   或者先安装 Python（安装时务必勾选 Add python.exe to PATH）：
echo   https://www.python.org/downloads/
echo.
echo   按任意键关闭窗口。
pause >nul
exit /b 1
