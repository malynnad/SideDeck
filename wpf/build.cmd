@echo off
set MSBUILD="C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\MSBuild\Current\Bin\MSBuild.exe"
if not exist %MSBUILD% (
  echo MSBuild not found at %MSBUILD%
  pause
  exit /b 1
)
%MSBUILD% "%~dp0iPadConsole.csproj" /p:Configuration=Release /nologo /v:minimal
if errorlevel 1 (
  echo.
  echo BUILD FAILED
) else (
  echo.
  echo Output: %~dp0bin\Release\iPadConsole.exe
)
pause
