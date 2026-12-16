@echo off
chcp 65001 >nul
title 懂片帝 TVBox 接口
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   未检测到 Node.js，请先安装：https://nodejs.org/  ^(选 LTS^)
  echo.
  pause
  exit /b 1
)

start "" http://127.0.0.1:9978/tvbox/
node server.mjs
pause
