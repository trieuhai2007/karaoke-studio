@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ========================================================
echo   Karaoke Studio - Khoi dong tren Windows
echo ========================================================
echo.

REM 1. Tim Python 3.10+
set "PY_CMD="
where py >nul 2>nul
if not errorlevel 1 (
    py -3 --version >nul 2>nul
    if not errorlevel 1 set "PY_CMD=py -3"
)
if not defined PY_CMD (
    where python >nul 2>nul
    if not errorlevel 1 set "PY_CMD=python"
)
if not defined PY_CMD (
    echo [LOI] Chua cai Python 3!
    echo Hay tai Python 3.10+ tai https://www.python.org/downloads/
    echo Luu y: Nho tich o "Add Python to PATH" khi cai dat!
    pause
    exit /b 1
)

REM 2. Kiem tra FFmpeg - chi canh bao, khong chan
where ffmpeg >nul 2>nul
if errorlevel 1 (
    if not exist "C:\ffmpeg\bin\ffmpeg.exe" (
        if not exist "%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe" (
            echo [CANH BAO] Chua tim thay FFmpeg!
            echo Cai nhanh trong PowerShell/CMD:  winget install Gyan.FFmpeg
            echo Sau khi cai xong, dong cua so nay va mo lai Start_Windows.bat.
            echo.
        )
    )
)

REM 3. Tu dong tao venv va cai requirements.txt lan dau
if not exist "venv\Scripts\python.exe" (
    echo [*] Lan dau chay: Dang tao moi truong ao Python venv...
    %PY_CMD% -m venv venv
    if errorlevel 1 (
        echo [LOI] Khong tao duoc venv!
        pause
        exit /b 1
    )
    echo [*] Dang cai thu vien co ban tu requirements.txt...
    "venv\Scripts\python.exe" -m pip install --upgrade pip
    "venv\Scripts\python.exe" -m pip install -r requirements.txt
    if errorlevel 1 (
        echo [LOI] Cai thu vien that bai! Kiem tra ket noi mang.
        pause
        exit /b 1
    )
)

REM 4. Khoi chay server va tu mo trinh duyet
"venv\Scripts\python.exe" run.py
if errorlevel 1 (
    echo.
    echo [LOI] Server dung dot ngot. Xem thong bao phia tren.
    pause
)
