@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ==================================================================
echo   Cai dat Local AI - Tach Beat + TuneStudio Singing AI - Windows
echo ==================================================================
echo.

if not exist "venv\Scripts\python.exe" goto :make_venv
goto :check_cuda

:make_venv
echo [*] Chua co venv, dang tao moi truong ao Python venv...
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
    echo [LOI] Chua cai Python 3! Hay cai Python 3.10+ truoc.
    pause
    exit /b 1
)
%PY_CMD% -m venv venv
if errorlevel 1 (
    echo [LOI] Khong tao duoc venv!
    pause
    exit /b 1
)
"venv\Scripts\python.exe" -m pip install --upgrade pip
"venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 (
    echo [LOI] Cai requirements.txt that bai!
    pause
    exit /b 1
)

:check_cuda
set "HAS_CUDA=0"
where nvidia-smi >nul 2>nul
if not errorlevel 1 (
    nvidia-smi >nul 2>nul
    if not errorlevel 1 set "HAS_CUDA=1"
)

if "%HAS_CUDA%"=="1" (
    echo [+] Phat hien GPU NVIDIA! Dang cai PyTorch CUDA + audio-separator[gpu]...
    "venv\Scripts\python.exe" -m pip install --upgrade torch torchaudio --index-url https://download.pytorch.org/whl/cu124
    "venv\Scripts\python.exe" -m pip install --upgrade "audio-separator[gpu]" audioread librosa onnx
) else (
    echo [i] Khong phat hien GPU NVIDIA. Dang cai ban CPU/ONNX - chay muot model MDX-Net 50MB...
    "venv\Scripts\python.exe" -m pip install --upgrade torch torchaudio
    "venv\Scripts\python.exe" -m pip install --upgrade "audio-separator[cpu]" audioread librosa onnx onnxruntime
)
if errorlevel 1 (
    echo [LOI] Cai dat Local AI gap su co. Xem thong bao phia tren.
    pause
    exit /b 1
)

echo.
echo [+] Kiem tra phan cung AI:
"venv\Scripts\python.exe" -c "import torch; from audio_separator.separator import Separator; print('  - PyTorch:', torch.__version__); print('  - CUDA GPU:', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else ''); print('  - audio-separator & TuneStudio AI: San sang!')"
echo.
echo Hoan tat! Mo Start_Windows.bat, vao Menu, Bo tach beat, Local AI de su dung!
pause
