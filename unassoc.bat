@echo off
chcp 65001 >nul 2>&1
setlocal EnableDelayedExpansion

REM ============================================================
REM  HuanXiang Player - Remove File Association
REM ============================================================

echo.
echo  HuanXiang Player - Remove File Association
echo.

set "PROGID=HuanXiangPlayer"
set "EXTS=mp4 mkv avi mov wmv flv webm ts m2ts mpg mpeg rmvb rm vob ogv 3gp m4v mxf mp3 flac aac ape tak tta wv mpc ofr alac wav ogg opus m4a dts ac3 av1 hevc h265 mka vi"

set COUNT=0
for %%E in (%EXTS%) do (
  REM Only clear the default if it currently points at our ProgID
  set "CUR="
  for /f "tokens=2*" %%A in ('reg query "HKCU\Software\Classes\.%%E" /ve 2^>nul ^| findstr /i "%PROGID%"') do set "CUR=1"
  if defined CUR (
    reg delete "HKCU\Software\Classes\.%%E" /ve /f >nul 2>&1
  )
  reg delete "HKCU\Software\Classes\.%%E\OpenWithProgids" /v "%PROGID%" /f >nul 2>&1
  set /a COUNT+=1
)

reg delete "HKCU\Software\Classes\%PROGID%" /f >nul 2>&1
reg delete "HKCU\Software\HuanXiangPlayer" /f >nul 2>&1
reg delete "HKCU\Software\RegisteredApplications" /v "HuanXiangPlayer" /f >nul 2>&1

echo.
echo  Removed association for %COUNT% formats.
echo.
pause
endlocal
