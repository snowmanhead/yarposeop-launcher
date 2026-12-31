<#
.SYNOPSIS
    Installs 야르포섭 런처 (Yarposeop Launcher) for the current Windows user using ONLY
    officially Authenticode-signed runtimes (OpenJS Node.js + Microsoft Edge / Google Chrome app mode + Java 21),
    avoiding unsigned .exe Smart App Control blocks, and registers it in Windows Start Menu (All Apps) and Apps & Features.
#>
param(
    [string]$SourceRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
    [switch]$NoDesktopShortcut
)

$ErrorActionPreference = 'Stop'

$launcherSrc = Join-Path $SourceRoot 'launcher'
$installBase = Join-Path $env:LOCALAPPDATA 'YarposeopLauncher'
$appInstallDir = Join-Path $installBase 'app'

Write-Host '=== 야르런처 Windows 앱 설치 ===' -ForegroundColor Cyan

# 1. Verify signed Node.js runtime exists
$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw 'Node.js(node.exe)가 설치되어 있지 않습니다. https://nodejs.org 에서 공식 LTS를 먼저 설치해 주세요.'
}
$nodeExe = $nodeCmd.Source
Write-Host "[1/5] Node.js 확인: $nodeExe"

# 2. Copy launcher application payload into %LOCALAPPDATA%\YarposeopLauncher\app
Write-Host "[2/5] 앱 파일 설치 중: $appInstallDir"
New-Item -ItemType Directory -Force -Path $appInstallDir | Out-Null

Copy-Item (Join-Path $launcherSrc 'desktop-host.js') (Join-Path $appInstallDir 'desktop-host.js') -Force
Copy-Item (Join-Path $launcherSrc 'package.json') (Join-Path $appInstallDir 'package.json') -Force

$appDst = Join-Path $appInstallDir 'app'
if (Test-Path $appDst) { Remove-Item -Recurse -Force $appDst }
Copy-Item (Join-Path $launcherSrc 'app') $appDst -Recurse -Force

$buildDst = Join-Path $appInstallDir 'build'
if (Test-Path $buildDst) { Remove-Item -Recurse -Force $buildDst }
Copy-Item (Join-Path $launcherSrc 'build') $buildDst -Recurse -Force

# Copy only runtime production dependencies needed by desktop-host.js (fast & lean!)
$nmSrc = Join-Path $launcherSrc 'node_modules'
$nmDst = Join-Path $appInstallDir 'node_modules'
if (-not (Test-Path $nmSrc)) {
    throw "launcher\node_modules가 없습니다. 먼저 'npm --prefix launcher install'을 실행해 주세요."
}

# Use robocopy for fast, reliable node_modules mirror (excludes huge unused electron/electron-builder dev binaries!)
$excludeDirs = @('electron', 'electron-builder', 'app-builder-bin', '7zip-bin', 'eslint', '@stylistic')
$roboArgs = @($nmSrc, $nmDst, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NC', '/NS', '/NP', '/XD') + $excludeDirs
& robocopy @roboArgs | Out-Null
if ($LASTEXITCODE -ge 8) {
    throw "의존성 복사 중 오류가 발생했습니다 (robocopy exit code $LASTEXITCODE)."
}

# Also install uninstaller script inside app folder
Copy-Item (Join-Path $PSScriptRoot 'uninstall-windows-app.ps1') (Join-Path $appInstallDir 'uninstall-windows-app.ps1') -Force

# 3. Create Windows Start Menu shortcut (%APPDATA%\Microsoft\Windows\Start Menu\Programs\야르포섭 런처.lnk)
#    so it appears directly in Windows 11 Start Menu -> All Apps grid!
$iconPath = Join-Path $buildDst 'icon.ico'
$hostScript = Join-Path $appInstallDir 'desktop-host.js'
$pwshExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$launchArgs = "-NoProfile -WindowStyle Hidden -Command `"Start-Process -WindowStyle Hidden -FilePath '$nodeExe' -ArgumentList '\`"$hostScript\`"'`""

$wsh = New-Object -ComObject WScript.Shell

$startMenuDir = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
$oldStartShortcut = Join-Path $startMenuDir '야르포섭 런처.lnk'
if (Test-Path $oldStartShortcut) { Remove-Item $oldStartShortcut -Force }
$startShortcutPath = Join-Path $startMenuDir '야르런처.lnk'
$sc = $wsh.CreateShortcut($startShortcutPath)
$sc.TargetPath = $pwshExe
$sc.Arguments = $launchArgs
$sc.WorkingDirectory = $appInstallDir
$sc.IconLocation = "$iconPath,0"
$sc.WindowStyle = 7
$sc.Description = '야르포섭 (yar.mcv.kr) 전용 Minecraft NeoForge 런처'
$sc.Save()
Write-Host "[3/5] 시작 메뉴(모든 앱) 등록 완료: $startShortcutPath"

# 4. Create Desktop shortcut
if (-not $NoDesktopShortcut) {
    $oldDesktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) '야르포섭 런처.lnk'
    if (Test-Path $oldDesktopShortcut) { Remove-Item $oldDesktopShortcut -Force }
    $desktopShortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) '야르런처.lnk'
    $dsc = $wsh.CreateShortcut($desktopShortcutPath)
    $dsc.TargetPath = $pwshExe
    $dsc.Arguments = $launchArgs
    $dsc.WorkingDirectory = $appInstallDir
    $dsc.IconLocation = "$iconPath,0"
    $dsc.WindowStyle = 7
    $dsc.Description = '야르포섭 (yar.mcv.kr) 전용 Minecraft NeoForge 런처'
    $dsc.Save()
    Write-Host "[4/5] 바탕 화면 바로가기 생성 완료: $desktopShortcutPath"
}

# 5. Register in Windows Installed Apps (Per-user HKCU Uninstall key — no admin required)
$regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\YarposeopLauncher'
New-Item -Path $regPath -Force | Out-Null
$pkg = Get-Content (Join-Path $appInstallDir 'package.json') -Raw | ConvertFrom-Json
$uninstallScript = Join-Path $appInstallDir 'uninstall-windows-app.ps1'

Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value '야르런처'
Set-ItemProperty -Path $regPath -Name 'DisplayVersion' -Value $pkg.version
Set-ItemProperty -Path $regPath -Name 'Publisher' -Value '야르포섭 운영팀'
Set-ItemProperty -Path $regPath -Name 'DisplayIcon' -Value $iconPath
Set-ItemProperty -Path $regPath -Name 'InstallLocation' -Value $appInstallDir
Set-ItemProperty -Path $regPath -Name 'URLInfoAbout' -Value 'https://discord.gg/wtY4zmB8yG'
Set-ItemProperty -Path $regPath -Name 'NoModify' -Value 1 -Type DWord
Set-ItemProperty -Path $regPath -Name 'NoRepair' -Value 1 -Type DWord
Set-ItemProperty -Path $regPath -Name 'UninstallString' -Value "`"$pwshExe`" -NoProfile -ExecutionPolicy Bypass -File `"$uninstallScript`""

Write-Host '[5/5] Windows 설치된 앱 목록 등록 완료!' -ForegroundColor Green
Write-Host ''
Write-Host '설치가 완료되었습니다! Windows 시작 메뉴 -> 모든 앱 또는 바탕 화면에서 "야르런처"를 실행해 보세요.' -ForegroundColor Yellow
