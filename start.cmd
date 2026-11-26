@echo off
cd /d "%~dp0"
if not exist logs mkdir logs
node server.js >> logs\ferry.log 2>&1
