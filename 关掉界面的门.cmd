@echo off
rem ASCII only: the messages come from the PowerShell script. The mark goes first, so it works even if PowerShell does not.
>"%~dp0door-is-off" echo closed by hand
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\door.ps1"
echo.
pause
