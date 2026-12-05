@echo off
cd /d "%~dp0"
if exist "node_modules\electron\dist\electron.exe" (
  start "" "node_modules\electron\dist\electron.exe" .
) else (
  echo Electron belum terpasang. Menjalankan npm install...
  call npm install
  start "" "node_modules\electron\dist\electron.exe" .
)
