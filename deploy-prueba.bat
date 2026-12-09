@echo off
setlocal EnableDelayedExpansion
title Deploy de Prueba - Barsalitsuni

echo ============================================================
echo   BARSALITSUNI - DEPLOY DE PRUEBA (PREVIEW)
echo ============================================================
echo.
echo   Sitio de produccion (barsalitsuni.vercel.app): NO SE TOCA
echo.
echo Desplegando en Vercel... Por favor espera unos segundos.
echo.

set "PREVIEW_URL="
set "TEMP_OUT=%TEMP%\vercel_preview_%RANDOM%.txt"

call npx vercel --yes > "%TEMP_OUT%" 2>&1
set "EXIT_CODE=%ERRORLEVEL%"

type "%TEMP_OUT%"

for /f "tokens=1,2" %%A in ('type "%TEMP_OUT%"') do (
    if /i "%%A"=="Preview" (
        set "PREVIEW_URL=%%B"
    )
)

if exist "%TEMP_OUT%" del /f /q "%TEMP_OUT%"

if not "!PREVIEW_URL!"=="" (
    echo.
    echo ============================================================
    echo   DESPLIEGUE EXITOSO
    echo.
    echo   URL de prueba:
    echo   !PREVIEW_URL!
    echo.
    <nul set /p="!PREVIEW_URL!" | clip
    echo   [OK] La URL ha sido copiada automaticamente a tu portapapeles
    echo ============================================================
) else (
    if %EXIT_CODE% equ 0 (
        echo.
        echo ============================================================
        echo   Despliegue finalizado. Revisa la URL arriba.
        echo ============================================================
    ) else (
        echo.
        echo ============================================================
        echo   Error en el despliegue.
        echo   Si tu sesion expiro, ejecuta: npx vercel login
        echo ============================================================
    )
)

echo.
pause
