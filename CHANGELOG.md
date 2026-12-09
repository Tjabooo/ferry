# Changelog

All notable changes to this project are listed here ([Keep a Changelog](https://keepachangelog.com), [SemVer](https://semver.org)).

## [Unreleased]

- `ferry-ssh` works against Linux/macOS servers (`FERRY_REMOTE_DIR=/abs/path` or `~/path`); it only spoke cmd.exe before.
- A folder page that hits a vanished file or an unreadable folder answers 500 instead of stopping the server (and every running download).
- `?ps1` one-line PowerShell download for folder links (Windows `curl.exe`, keeps subfolders, resumes).

## [0.2.0] - 2026-11-29

- Folder links: a download page listing every file in the folder with its own resumable link, plus `?list` for `wget -i` and download managers.
- `ferry-ssh put` uploads folders; `ferry-ssh rm` deletes folders and refuses an empty name.

## [0.1.0] - 2026-11-26

- First release.
