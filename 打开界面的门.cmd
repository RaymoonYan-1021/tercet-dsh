@echo off
rem ASCII only: the messages come from the PowerShell script
del /f /q "%~dp0door-is-off" 2>nul
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\door.ps1"
echo.
pause
