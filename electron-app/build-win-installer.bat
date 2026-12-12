@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

REM ============================================================
REM  MP4ToGIF Windows 安装包构建（electron-builder）
REM  产物：dist\builder\ 下的 NSIS 安装包 .exe 与便携 .zip
REM  前置：Node.js 18+；本脚本需在 Windows 本机（或含 wine 的 CI）运行
REM  配置：electron-builder.yml（x64，oneClick=false，可选安装目录）
REM ============================================================

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本。
  exit /b 1
)

echo [1/2] 安装 / 校验依赖 ...
call npm install
if errorlevel 1 (
  echo [错误] 依赖安装失败。
  exit /b 1
)

echo [2/2] 构建 NSIS 安装包与 ZIP ...
call npm run dist:win
if errorlevel 1 (
  echo [错误] electron-builder 构建失败，请查看上方日志。
  exit /b 1
)

echo.
echo [完成] 产物位于 dist\builder\ 目录：
echo   - MP4ToGIF-1.7.0-win-x64-setup.exe（NSIS 安装包）
echo   - MP4ToGIF-1.7.0-win-x64.zip（便携包）
endlocal
