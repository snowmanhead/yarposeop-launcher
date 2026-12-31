<#
.SYNOPSIS
    Uninstalls 야르포섭 런처 app files & Windows Start Menu / Apps & Features registration
    while preserving player saves and game data in %LOCALAPPDATA%\YarposeopLauncher\instances\.
#>
$ErrorActionPreference = 'SilentlyContinue'

$appInstallDir = Join-Path $env:LOCALAPPDATA 'YarposeopLauncher\app'
$startShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\야르포섭 런처.lnk'
$desktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) '야르포섭 런처.lnk'
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\YarposeopLauncher'

if (Test-Path $startShortcut) { Remove-Item $startShortcut -Force }
if (Test-Path $desktopShortcut) { Remove-Item $desktopShortcut -Force }
if (Test-Path $regPath) { Remove-Item $regPath -Recurse -Force }
if (Test-Path $appInstallDir) { Remove-Item $appInstallDir -Recurse -Force }

Write-Host '야르포섭 런처 앱이 제거되었습니다. (플레이어 세이브 데이터는 보존됩니다.)' -ForegroundColor Yellow
