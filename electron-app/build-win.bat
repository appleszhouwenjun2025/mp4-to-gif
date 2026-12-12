@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
cd /d "%~dp0"

REM ============================================================
REM  MP4ToGIF Windows x64 便携包一键打包脚本（在 Windows 本机运行）
REM  产物：dist\MP4ToGIF-win32-x64\ 与 dist\MP4ToGIF-win32-x64.zip
REM  前置：已安装 Node.js 18+（含 npm），首次打包需联网下载 Electron
REM ============================================================

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本：https://nodejs.org/
  exit /b 1
)

echo [1/4] 安装 / 校验依赖 ...
REM Electron 运行时与 electron-builder 二进制走国内镜像，避免 GitHub 直连超时
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"
call npm install
if errorlevel 1 (
  echo [错误] 依赖安装失败，请检查网络后重试。
  exit /b 1
)

echo [2/4] 用 electron-packager 组装 Electron 运行时目录 ...
npx electron-packager . MP4ToGIF --platform=win32 --arch=x64 --out=dist --overwrite --icon=build\icon.ico
if errorlevel 1 (
  echo [错误] electron-packager 打包失败。
  exit /b 1
)

set "OUT=dist\MP4ToGIF-win32-x64"
if not exist "%OUT%" (
  echo [错误] 未找到输出目录 %OUT%
  exit /b 1
)

echo [3/4] 拷贝应用源码、页面与内置二进制 ...
REM 主进程 / 桥接 / 清单 -> resources\app\
copy /y main.js "%OUT%\resources\app\" >nul
copy /y preload.js "%OUT%\resources\app\" >nul
copy /y package.json "%OUT%\resources\app\" >nul
REM 纯函数 / ZIP 工具库 -> resources\app\lib\
if not exist "%OUT%\resources\app\lib" mkdir "%OUT%\resources\app\lib"
xcopy /e /i /y lib "%OUT%\resources\app\lib" >nul
REM 页面与浏览器侧第三方库 -> resources\app\app\
if not exist "%OUT%\resources\app\app" mkdir "%OUT%\resources\app\app"
copy /y app\index.html "%OUT%\resources\app\app\" >nul
xcopy /e /i /y app\vendor "%OUT%\resources\app\app\vendor" >nul
REM 青柠图标 -> resources\app\build\
if not exist "%OUT%\resources\app\build" mkdir "%OUT%\resources\app\build"
copy /y build\icon.png "%OUT%\resources\app\build\" >nul
REM 内置 FFmpeg / gifsicle -> resources\ 对应目录
if not exist "%OUT%\resources\ffmpeg" mkdir "%OUT%\resources\ffmpeg"
if not exist "%OUT%\resources\gifsicle" mkdir "%OUT%\resources\gifsicle"
copy /y resources\ffmpeg\ffmpeg.exe "%OUT%\resources\ffmpeg\" >nul
copy /y resources\gifsicle\gifsicle.exe "%OUT%\resources\gifsicle\" >nul
REM 网页视频下载器 yt-dlp -> resources\ydlp\
if not exist "%OUT%\resources\ydlp" mkdir "%OUT%\resources\ydlp"
copy /y resources\ydlp\yt-dlp.exe "%OUT%\resources\ydlp\" >nul

echo [4/4] 压缩为便携 ZIP ...
if exist "dist\MP4ToGIF-win32-x64.zip" del /f /q "dist\MP4ToGIF-win32-x64.zip"
powershell -NoProfile -Command "Compress-Archive -Path '%OUT%\*' -DestinationPath 'dist\MP4ToGIF-win32-x64.zip' -Force"
if errorlevel 1 (
  echo [错误] ZIP 压缩失败。
  exit /b 1
)

echo.
echo [完成] 便携包已生成：
echo   目录：%OUT%
echo   ZIP ：dist\MP4ToGIF-win32-x64.zip
echo.
echo 校验：解压 ZIP 后运行 MP4ToGIF.exe；如能打开主界面即打包正常。
endlocal
