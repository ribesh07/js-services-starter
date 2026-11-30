@echo off
rem Double-click to set up Docker Engine in WSL (no Docker Desktop) for J1soft Services Manager.
rem Optional: drag your docker-compose folder onto this file to also validate it and pull its images.
setlocal
if "%~1"=="" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Docker-WSL.ps1"
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Docker-WSL.ps1" -ProjectPath "%~1"
)
