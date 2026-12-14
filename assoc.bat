@echo off
chcp 65001 >nul 2>&1
setlocal EnableDelayedExpansion

REM ============================================================
REM  HuanXiang Player - File Association
REM  Registers common media extensions to open with this player
REM  Scope: current user only (HKCU), no admin needed
REM ============================================================

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "EXE=%ROOT%\dist\HuanXiang Player-win32-x64\HuanXiang Player.exe"

if not exist "%EXE%" (
  echo [ERROR] Main program not found:
  echo         %EXE%
  pause
  exit /b 1
)

echo.
echo  HuanXiang Player - File Association
echo  Program: %EXE%
echo.
echo  This sets HuanXiang Player as the default handler for common
echo  media formats. Current user only. Undo with unassoc.bat
echo.
set /p CONFIRM=  Continue? (Y/N)
if /i not "%CONFIRM%"=="Y" (
  echo Cancelled.
  exit /b 0
)

REM --- ProgID definition ---
set "PROGID=HuanXiangPlayer"

reg add "HKCU\Software\Classes\%PROGID%" /ve /d "HuanXiang Media File" /f >nul 2>&1
reg add "HKCU\Software\Classes\%PROGID%\DefaultIcon" /ve /d "\"%EXE%\",0" /f >nul 2>&1
reg add "HKCU\Software\Classes\%PROGID%\shell\open\command" /ve /d "\"%EXE%\" \"%%1\"" /f >nul 2>&1

REM --- Capabilities (shows up in Windows Settings > Default apps) ---
set "CAP=HKCU\Software\HuanXiangPlayer\Capabilities"
reg add "%CAP%" /ve /d "HuanXiang Player" /f >nul 2>&1
reg add "%CAP%" /v "ApplicationName" /d "HuanXiang Player" /f >nul 2>&1
reg add "%CAP%" /v "ApplicationDescription" /d "High performance local media player" /f >nul 2>&1
reg add "%CAP%" /v "ApplicationIcon" /d "\"%EXE%\",0" /f >nul 2>&1
reg add "HKCU\Software\RegisteredApplications" /v "HuanXiangPlayer" /d "Software\HuanXiangPlayer\Capabilities" /f >nul 2>&1

REM --- Extension list ---
set "EXTS=mp4 mkv avi mov wmv flv webm ts m2ts mpg mpeg rmvb rm vob ogv 3gp m4v mxf mp3 flac aac ape tak tta wv mpc ofr alac wav ogg opus m4a dts ac3 av1 hevc h265 mka"

echo.
set COUNT=0
for %%E in (%EXTS%) do (
  reg add "HKCU\Software\Classes\.%%E" /ve /d "%PROGID%" /f >nul 2>&1
  reg add "HKCU\Software\Classes\.%%E\OpenWithProgids" /v "%PROGID%" /t REG_NONE /d "" /f >nul 2>&1
  set /a COUNT+=1
)

echo  Done. Associated %COUNT% formats.
echo.
echo  NOTE: Windows may still show the old default app.
echo        Open Settings - Apps - Default apps, search "HuanXiang Player"
echo        and set it as default for all formats at once.
echo.
pause
endlocal
