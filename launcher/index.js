'use strict'

const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron')
const { autoUpdater } = require('electron-updater')
const fs = require('fs')
const path = require('path')
const { AZURE_CLIENT_ID } = require('./app/assets/js/ipcconstants')
const {
    APP_NAME,
    SERVER_NAME,
    SERVER_HOST,
    SERVER_PORT,
    DEFAULT_MINECRAFT_VERSION,
    DEFAULT_NEOFORGE_VERSION,
    DEFAULT_JAVA_MAJOR,
    DEFAULT_CHANNEL,
    DISCORD_INVITE_URL
} = require('./app/assets/js/yarposeop/constants')
const { YarConfigManager } = require('./app/assets/js/yarposeop/config')
const { YarLogger } = require('./app/assets/js/yarposeop/logger')
const { detectJavaRuntime, ensureJavaRuntime } = require('./app/assets/js/yarposeop/java-manager')
const { SyncManager } = require('./app/assets/js/yarposeop/sync-manager')
const { NeoForgeAdapter, ensureResourcePacksEnabled } = require('./app/assets/js/yarposeop/neoforge-adapter')
const { exportDiagnosticBundle } = require('./app/assets/js/yarposeop/diagnostics')
const { resolveLauncherButtonState } = require('./app/assets/js/yarposeop/state-machine')
const { exchangeMicrosoftCode, ensureFreshMicrosoftSession } = require('./app/assets/js/yarposeop/ms-auth')
const { pingMinecraftServer } = require('./app/assets/js/yarposeop/core/mc-ping')

const REDIRECT_URI_PREFIX = 'https://login.microsoftonline.com/common/oauth2/nativeclient?'

let mainWindow = null
let msAuthWindow = null
let configManager = null
let logger = null
let syncManager = null
let neoforgeAdapter = null

const runtimeState = {
    installing: false,
    updating: false,
    verifying: false,
    gameRunning: false,
    integrityVerified: false,
    offline: false,
    offlineMessage: null,
    blockingError: null,
    lastErrorSummary: null,
    remotePointer: null,
    remoteManifest: null,
    news: { updatedAt: null, items: [], links: [] },
    serverStatus: null,
    javaInfo: null,
    updateRequired: false,
    isInstalled: false,
    progress: null,
    launcherUpdate: { status: 'idle', info: null }
}

function getIconPath() {
    const ico = path.join(__dirname, 'build', 'icon.ico')
    if (process.platform === 'win32' && fs.existsSync(ico)) return ico
    const appIco = path.join(__dirname, 'app', 'assets', 'images', 'app-icon.ico')
    if (process.platform === 'win32' && fs.existsSync(appIco)) return appIco
    const png = path.join(__dirname, 'app', 'assets', 'images', 'app-icon-512.png')
    return fs.existsSync(png) ? png : undefined
}

function initServices() {
    configManager = new YarConfigManager()
    logger = new YarLogger(configManager.paths.launcherLogsDir)
    syncManager = new SyncManager({
        paths: configManager.paths,
        logger,
        allowInsecureHttp: false
    })
    neoforgeAdapter = new NeoForgeAdapter({
        paths: configManager.paths,
        logger
    })
    logger.info('App', `${APP_NAME} v${app.getVersion()} initialized. DataRoot=${configManager.paths.root}`)
}

function getSnapshot() {
    const settings = configManager.getPublicSettings()
    const activeProfile = configManager.getActiveProfile()
    const installed = configManager.getInstalledState(activeProfile.id)
    const maintenanceActive = activeProfile.id === 'prod' && Boolean(runtimeState.serverStatus?.maintenance?.active)
    const maintenanceMessage = runtimeState.serverStatus?.maintenance?.message || ''

    const buttonState = resolveLauncherButtonState({
        gameRunning: runtimeState.gameRunning,
        verifying: runtimeState.verifying,
        installing: runtimeState.installing,
        updating: runtimeState.updating,
        blockingError: runtimeState.blockingError,
        isInstalled: runtimeState.isInstalled,
        updateRequired: runtimeState.updateRequired,
        maintenanceActive,
        maintenanceMessage,
        integrityVerified: runtimeState.integrityVerified,
        offline: runtimeState.offline,
        signedIn: Boolean(settings.account)
    })

    return {
        appName: APP_NAME,
        appVersion: app.getVersion(),
        discordUrl: DISCORD_INVITE_URL,
        activeProfile,
        profiles: settings.profiles,
        settings,
        buttonState,
        isInstalled: runtimeState.isInstalled,
        updateRequired: runtimeState.updateRequired,
        integrityVerified: runtimeState.integrityVerified,
        offline: runtimeState.offline,
        offlineMessage: runtimeState.offlineMessage,
        blockingError: runtimeState.blockingError,
        lastErrorSummary: runtimeState.lastErrorSummary,
        gameRunning: runtimeState.gameRunning,
        progress: runtimeState.progress,
        javaInfo: runtimeState.javaInfo,
        remoteRelease: runtimeState.remotePointer?.release || null,
        installedRelease: installed?.release || null,
        pinnedVersions: {
            minecraft: runtimeState.remoteManifest?.minecraft || installed?.minecraft || DEFAULT_MINECRAFT_VERSION,
            neoforge: runtimeState.remoteManifest?.neoforge || installed?.neoforge || DEFAULT_NEOFORGE_VERSION,
            java: runtimeState.remoteManifest?.java || installed?.java || DEFAULT_JAVA_MAJOR,
            modpack: runtimeState.remotePointer?.release || installed?.release || '미설치'
        },
        news: runtimeState.news,
        serverStatus: runtimeState.serverStatus,
        launcherUpdate: runtimeState.launcherUpdate
    }
}

function broadcastState() {
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app:state', getSnapshot())
    }
}

function broadcastProgress(progress) {
    runtimeState.progress = progress
    if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('app:progress', progress)
    }
}

function checkLocalInstalledState() {
    const installed = configManager.getInstalledState()
    if (!installed?.minecraft || !installed?.neoforge) {
        runtimeState.isInstalled = false
        return false
    }
    const ok = neoforgeAdapter.isRuntimeInstalled(installed.minecraft, installed.neoforge)
    runtimeState.isInstalled = ok
    return ok
}

async function switchProfile(profileId) {
    if (runtimeState.installing || runtimeState.updating || runtimeState.verifying || runtimeState.gameRunning) {
        throw new Error('설치·업데이트 또는 게임 실행 중에는 인스턴스를 전환할 수 없습니다.')
    }
    const { profile, paths } = configManager.setSelectedProfile(profileId)
    syncManager = new SyncManager({ paths, logger, allowInsecureHttp: false })
    neoforgeAdapter = new NeoForgeAdapter({ paths, logger })
    runtimeState.remotePointer = null
    runtimeState.remoteManifest = null
    runtimeState.blockingError = null
    runtimeState.offline = false
    runtimeState.offlineMessage = null
    runtimeState.integrityVerified = false
    runtimeState.updateRequired = false
    logger.info('Profile', `Switched active instance profile to '${profile.id}' (channel=${profile.channel}, dir=${paths.instanceDir})`)
    return refreshMetadataAndStatus()
}

async function refreshMetadataAndStatus() {
    const releaseUrl = configManager.data.releaseServiceUrl
    const activeProfile = configManager.getActiveProfile()
    const targetServer = configManager.getProfileServer(activeProfile.id)
    const installed = configManager.getInstalledState(activeProfile.id)
    checkLocalInstalledState()

    // Detect Java runtime
    const requiredJava = runtimeState.remoteManifest?.java || installed?.java || DEFAULT_JAVA_MAJOR
    runtimeState.javaInfo = await detectJavaRuntime(
        configManager.paths.runtimeDir,
        requiredJava,
        configManager.data.javaPath
    )

    // Fetch release metadata for the active profile's channel (stable vs debug)
    try {
        const { pointer, manifest } = await syncManager.fetchVerifiedRelease(releaseUrl, activeProfile.channel || DEFAULT_CHANNEL)
        runtimeState.remotePointer = pointer
        runtimeState.remoteManifest = manifest
        runtimeState.offline = false
        runtimeState.offlineMessage = null
        runtimeState.blockingError = null

        // Re-check Java against pinned manifest Java version
        runtimeState.javaInfo = await detectJavaRuntime(
            configManager.paths.runtimeDir,
            manifest.java,
            configManager.data.javaPath
        )

        const runtimeReady = neoforgeAdapter.isRuntimeInstalled(manifest.minecraft, manifest.neoforge)
        runtimeState.isInstalled = runtimeReady && Boolean(installed)

        if (!runtimeState.isInstalled) {
            runtimeState.updateRequired = false
            runtimeState.integrityVerified = false
        } else {
            const plan = await syncManager.computeSyncPlan(manifest)
            const versionMismatch = installed?.release !== manifest.release
                || installed?.minecraft !== manifest.minecraft
                || installed?.neoforge !== manifest.neoforge
            runtimeState.updateRequired = versionMismatch || !plan.isClean
            runtimeState.integrityVerified = !runtimeState.updateRequired
        }
    } catch (err) {
        logger.warn('Refresh', `Release metadata check failed (${activeProfile.channel}): ${err.message}`)
        const isSecurityError = /서명|해시|traversal|rejected|HTTPS|불일치/i.test(err.message)
        if (isSecurityError) {
            runtimeState.blockingError = err.message
            runtimeState.lastErrorSummary = err.message
            runtimeState.integrityVerified = false
        } else {
            runtimeState.offline = true
            runtimeState.offlineMessage = '업데이트 서버에 연결할 수 없어 최신 버전 확인을 완료하지 못했습니다. 기존 설치된 클라이언트는 그대로 유지됩니다.'
            runtimeState.integrityVerified = false
        }
    }

    // Fetch news gracefully
    try {
        runtimeState.news = await syncManager.fetchNews(releaseUrl)
    } catch (err) {
        logger.warn('Refresh', `News fetch unavailable: ${err.message}`)
        if (!runtimeState.news || !Array.isArray(runtimeState.news.items)) {
            runtimeState.news = { updatedAt: null, items: [], links: [], unavailable: true }
        } else {
            runtimeState.news = { ...runtimeState.news, unavailable: true }
        }
    }

    // Fetch status: for debug profile or static GitHub/CDN hosts, ping the active profile's server directly
    const isStaticHost = activeProfile.id === 'debug' || /raw\.githubusercontent\.com|github\.io|r2\.dev|storage\.googleapis\.com/i.test(releaseUrl)
    let statusLoaded = false
    if (!isStaticHost) {
        try {
            runtimeState.serverStatus = await syncManager.fetchStatus(releaseUrl)
            statusLoaded = true
        } catch (err) {
            logger.warn('Refresh', `Status API unavailable (${err.message}); falling back to direct SLP ping to ${targetServer.host}:${targetServer.port}`)
        }
    }

    if (!statusLoaded) {
        let maintenance = { active: false, title: '', message: '' }
        if (activeProfile.id === 'prod') {
            try {
                const m = await syncManager.fetchMaintenance(releaseUrl)
                if (m && typeof m === 'object') {
                    maintenance = { active: Boolean(m.active), title: m.title || '', message: m.message || '' }
                }
            } catch {
                // Optional maintenance.json not present
            }
        }

        const directPing = await pingMinecraftServer(targetServer.host, targetServer.port)
        runtimeState.serverStatus = {
            serverName: targetServer.name || SERVER_NAME,
            address: targetServer.host,
            port: targetServer.port,
            profileId: activeProfile.id,
            channel: activeProfile.channel,
            online: directPing.online,
            latencyMs: directPing.latencyMs ?? null,
            players: {
                online: directPing.playersOnline ?? 0,
                max: directPing.playersMax ?? 0,
                sample: directPing.samplePlayers || []
            },
            motd: directPing.motd || '',
            versions: {
                minecraft: runtimeState.remoteManifest?.minecraft || installed?.minecraft || DEFAULT_MINECRAFT_VERSION,
                neoforge: runtimeState.remoteManifest?.neoforge || installed?.neoforge || DEFAULT_NEOFORGE_VERSION,
                java: runtimeState.remoteManifest?.java || installed?.java || DEFAULT_JAVA_MAJOR,
                modpack: runtimeState.remotePointer?.release || installed?.release || '미확인'
            },
            maintenance,
            directPingFallback: !isStaticHost,
            checkedAt: new Date().toISOString()
        }
    }

    broadcastState()
    return getSnapshot()
}

async function runInstallOrUpdate({ forceRepair = false } = {}) {
    if (runtimeState.installing || runtimeState.updating || runtimeState.verifying || runtimeState.gameRunning) {
        throw new Error('이미 다른 작업이 진행 중입니다.')
    }

    const wasInstalled = runtimeState.isInstalled
    if (forceRepair) {
        runtimeState.verifying = true
    } else if (wasInstalled) {
        runtimeState.updating = true
    } else {
        runtimeState.installing = true
    }
    runtimeState.blockingError = null
    runtimeState.progress = { stage: 'preflight', message: '사전 검사 및 매니페스트 검증 중...', percent: 2 }
    broadcastState()

    try {
        const activeProfile = configManager.getActiveProfile()
        const targetServer = configManager.getProfileServer(activeProfile.id)
        const { pointer, manifest } = await syncManager.fetchVerifiedRelease(
            configManager.data.releaseServiceUrl,
            activeProfile.channel || DEFAULT_CHANNEL
        )
        runtimeState.remotePointer = pointer
        runtimeState.remoteManifest = manifest
        runtimeState.offline = false
        runtimeState.offlineMessage = null

        // 1. Ensure exact pinned 64-bit Java runtime
        broadcastProgress({ stage: 'java', message: `Java ${manifest.java} (64-bit) 런타임 확인 중...`, percent: 8 })
        const javaInfo = await ensureJavaRuntime(
            configManager.paths,
            manifest.java,
            configManager.data.javaPath,
            (p) => broadcastProgress({ ...p, percent: Math.min(20, Math.round(8 + (p.percent || 0) * 0.12)) }),
            logger
        )
        runtimeState.javaInfo = javaInfo

        // 2. Ensure Minecraft + Official NeoForge runtime in active profile's isolated instance
        await neoforgeAdapter.prepareRuntime({
            mcVersion: manifest.minecraft,
            neoforgeVersion: manifest.neoforge,
            javaCliPath: javaInfo.cliPath,
            forceReinstall: forceRepair,
            server: activeProfile.id === 'debug' ? targetServer : (manifest.server || targetServer)
        }, (p) => broadcastProgress({ ...p, percent: Math.min(60, Math.round(20 + (p.percent || 0) * 0.40)) }))

        // 3. Synchronize & SHA-256 verify required mods and managed configs
        await syncManager.syncWithManifest(manifest, (p) => {
            broadcastProgress({ ...p, percent: Math.min(99, Math.round(60 + (p.percent || 0) * 0.39)) })
        })

        configManager.setInstalledState({
            release: manifest.release,
            minecraft: manifest.minecraft,
            neoforge: manifest.neoforge,
            java: manifest.java,
            channel: activeProfile.channel,
            manifestSha256: pointer.manifestSha256,
            installedAt: new Date().toISOString()
        }, activeProfile.id)

        runtimeState.isInstalled = true
        runtimeState.updateRequired = false
        runtimeState.integrityVerified = true
        runtimeState.blockingError = null
        runtimeState.lastErrorSummary = null
        broadcastProgress({ stage: 'done', message: `야르포섭 v${manifest.release} 준비 완료`, percent: 100 })
        logger.info('ClientSync', `Install/update succeeded for release ${manifest.release}`)
        return { ok: true, release: manifest.release }
    } catch (err) {
        logger.error('ClientSync', 'Install/update/repair failed', err)
        runtimeState.blockingError = err.message
        runtimeState.lastErrorSummary = err.message
        runtimeState.integrityVerified = false
        throw err
    } finally {
        runtimeState.installing = false
        runtimeState.updating = false
        runtimeState.verifying = false
        runtimeState.progress = null
        broadcastState()
    }
}

async function handleLaunchGame() {
    const snap = getSnapshot()
    if (!snap.buttonState.canPlay) {
        throw new Error(snap.buttonState.reason || '지금은 게임을 실행할 수 없습니다.')
    }

    // Validate & refresh Microsoft session if needed
    const account = await ensureFreshMicrosoftSession(configManager, logger)
    if (!account) {
        throw new Error('Microsoft 로그인 세션이 만료되었습니다. 다시 로그인해 주세요.')
    }

    // Pre-launch quick integrity check when online
    if (!runtimeState.offline && runtimeState.remoteManifest) {
        runtimeState.verifying = true
        broadcastState()
        try {
            const plan = await syncManager.computeSyncPlan(runtimeState.remoteManifest)
            if (!plan.isClean) {
                runtimeState.updateRequired = true
                runtimeState.integrityVerified = false
                throw new Error('클라이언트 파일 변경이 감지되었습니다. 먼저 업데이트 또는 복구를 완료해 주세요.')
            }
            runtimeState.integrityVerified = true
        } finally {
            runtimeState.verifying = false
            broadcastState()
        }
    }

    // Ensure bundled client resource packs are enabled if options.txt still has an empty resourcePacks list
    if (runtimeState.remoteManifest && configManager.paths.optionsTxtPath) {
        const managedPacks = (runtimeState.remoteManifest.files || [])
            .filter((f) => {
                const n = String(f.path || '').replace(/\\/g, '/')
                return n.startsWith('resourcepacks/') && n.toLowerCase().endsWith('.zip') && f.autoEnable !== false
            })
            .map((f) => path.basename(f.path))
        if (managedPacks.length > 0) {
            ensureResourcePacksEnabled(configManager.paths.optionsTxtPath, managedPacks, { onlyIfEmpty: true })
        }
    }

    const installed = configManager.getInstalledState()
    const javaInfo = await detectJavaRuntime(
        configManager.paths.runtimeDir,
        installed.java || DEFAULT_JAVA_MAJOR,
        configManager.data.javaPath
    )
    if (!javaInfo) {
        runtimeState.blockingError = `Java ${installed.java || DEFAULT_JAVA_MAJOR} (64-bit) 런타임을 찾을 수 없습니다. 복구 필요를 눌러 재설치해 주세요.`
        broadcastState()
        throw new Error(runtimeState.blockingError)
    }
    runtimeState.javaInfo = javaInfo

    runtimeState.gameRunning = true
    runtimeState.lastErrorSummary = null
    broadcastState()

    const behavior = configManager.data.launcherBehavior?.onGameLaunch || 'minimize'
    if (mainWindow && !mainWindow.isDestroyed()) {
        if (behavior === 'minimize') mainWindow.minimize()
        else if (behavior === 'hide') mainWindow.hide()
    }

    const result = neoforgeAdapter.launchGame({
        javaExecPath: javaInfo.path,
        mcVersion: installed.minecraft,
        neoforgeVersion: installed.neoforge,
        account,
        memory: configManager.data.memory,
        windowConfig: configManager.data.window,
        launcherVersion: app.getVersion(),
        onExit: (exitInfo) => {
            runtimeState.gameRunning = false
            if (exitInfo.crashed) {
                runtimeState.lastErrorSummary = exitInfo.summary
            }
            if (mainWindow && !mainWindow.isDestroyed()) {
                if (!mainWindow.isVisible()) mainWindow.show()
                if (mainWindow.isMinimized()) mainWindow.restore()
                mainWindow.webContents.send('game:event', exitInfo)
            }
            broadcastState()
        }
    })

    return result
}

function openMicrosoftOAuthWindow() {
    return new Promise((resolve, reject) => {
        if (msAuthWindow && !msAuthWindow.isDestroyed()) {
            msAuthWindow.focus()
            return reject(new Error('Microsoft 로그인 창이 이미 열려 있습니다.'))
        }

        let finished = false
        msAuthWindow = new BrowserWindow({
            title: '야르런처 — Microsoft 로그인',
            backgroundColor: '#0F172A',
            width: 520,
            height: 640,
            parent: mainWindow || undefined,
            modal: false,
            frame: true,
            icon: getIconPath(),
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true
            }
        })

        msAuthWindow.removeMenu()

        msAuthWindow.on('closed', () => {
            msAuthWindow = null
            if (!finished) {
                reject(new Error('Microsoft 로그인이 취소되었습니다.'))
            }
        })

        msAuthWindow.webContents.on('did-navigate', async (_event, uri) => {
            if (!uri.startsWith(REDIRECT_URI_PREFIX)) return
            finished = true
            const params = new URL(uri).searchParams
            const code = params.get('code')
            const errDesc = params.get('error_description') || params.get('error')
            if (msAuthWindow && !msAuthWindow.isDestroyed()) {
                msAuthWindow.close()
            }
            if (errDesc || !code) {
                return reject(new Error(errDesc || 'Microsoft 인증 코드를 받지 못했습니다.'))
            }
            try {
                const account = await exchangeMicrosoftCode(code, false)
                const pub = configManager.setMicrosoftAccount(account)
                logger.info('MsAuth', `Signed in Microsoft account: ${pub.displayName}`)
                broadcastState()
                resolve(pub)
            } catch (err) {
                logger.error('MsAuth', 'Microsoft OAuth exchange failed', err)
                reject(err)
            }
        })

        const authUrl = `https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?prompt=select_account&client_id=${encodeURIComponent(AZURE_CLIENT_ID)}&response_type=code&scope=XboxLive.signin%20offline_access&redirect_uri=https://login.microsoftonline.com/common/oauth2/nativeclient`
        msAuthWindow.loadURL(authUrl)
    })
}

function setupAutoUpdater() {
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true

    const emitUpdater = (status, info = null) => {
        runtimeState.launcherUpdate = { status, info }
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('updater:event', runtimeState.launcherUpdate)
        }
    }

    autoUpdater.on('checking-for-update', () => emitUpdater('checking'))
    autoUpdater.on('update-available', (info) => emitUpdater('available', { version: info.version }))
    autoUpdater.on('update-not-available', () => emitUpdater('up-to-date'))
    autoUpdater.on('update-downloaded', (info) => emitUpdater('downloaded', { version: info.version }))
    autoUpdater.on('error', (err) => emitUpdater('error', { message: err?.message || '업데이트 확인 실패' }))
}

function registerIpcHandlers() {
    ipcMain.handle('window:minimize', () => mainWindow?.minimize())
    ipcMain.handle('window:toggle-maximize', () => {
        if (!mainWindow) return
        if (mainWindow.isMaximized()) mainWindow.unmaximize()
        else mainWindow.maximize()
    })
    ipcMain.handle('window:close', () => mainWindow?.close())

    ipcMain.handle('app:bootstrap', async () => {
        return refreshMetadataAndStatus()
    })
    ipcMain.handle('app:refresh', async () => {
        return refreshMetadataAndStatus()
    })
    ipcMain.handle('profile:select', async (_e, profileId) => {
        return switchProfile(profileId)
    })

    ipcMain.handle('client:install-or-update', async () => runInstallOrUpdate({ forceRepair: false }))
    ipcMain.handle('client:verify-repair', async () => runInstallOrUpdate({ forceRepair: true }))
    ipcMain.handle('client:launch', async () => handleLaunchGame())

    ipcMain.handle('client:reset', async (_e, opts = {}) => {
        if (runtimeState.gameRunning) {
            throw new Error('게임 실행 중에는 인스턴스를 초기화할 수 없습니다.')
        }
        syncManager.resetInstance({ preserveSaves: opts.preserveSaves !== false })
        configManager.setInstalledState(null)
        runtimeState.isInstalled = false
        runtimeState.integrityVerified = false
        runtimeState.blockingError = null
        broadcastState()
        return { ok: true }
    })

    ipcMain.handle('auth:ms-login', async () => openMicrosoftOAuthWindow())
    ipcMain.handle('auth:ms-logout', async () => {
        configManager.setMicrosoftAccount(null)
        logger.info('MsAuth', 'Signed out Microsoft account.')
        broadcastState()
        return { ok: true }
    })

    ipcMain.handle('settings:get', () => configManager.getPublicSettings())
    ipcMain.handle('settings:update', async (_e, patch) => {
        const updated = configManager.updateSettings(patch)
        syncManager = new SyncManager({ paths: configManager.paths, logger })
        neoforgeAdapter = new NeoForgeAdapter({ paths: configManager.paths, logger })
        broadcastState()
        return updated
    })
    ipcMain.handle('settings:pick-dir', async () => {
        const res = await dialog.showOpenDialog(mainWindow, {
            title: '야르런처 데이터 폴더 선택 (.minecraft 외 독립 폴더)',
            properties: ['openDirectory', 'createDirectory']
        })
        if (res.canceled || !res.filePaths[0]) return null
        return res.filePaths[0]
    })
    ipcMain.handle('settings:pick-java', async () => {
        const res = await dialog.showOpenDialog(mainWindow, {
            title: 'Java 21 실행 파일 선택 (javaw.exe / java.exe)',
            filters: [{ name: 'Java Executable', extensions: ['exe'] }],
            properties: ['openFile']
        })
        if (res.canceled || !res.filePaths[0]) return null
        return res.filePaths[0]
    })

    ipcMain.handle('java:detect', async () => {
        const required = runtimeState.remoteManifest?.java || DEFAULT_JAVA_MAJOR
        runtimeState.javaInfo = await detectJavaRuntime(
            configManager.paths.runtimeDir,
            required,
            configManager.data.javaPath
        )
        broadcastState()
        return runtimeState.javaInfo
    })
    ipcMain.handle('java:install', async () => {
        const required = runtimeState.remoteManifest?.java || DEFAULT_JAVA_MAJOR
        runtimeState.javaInfo = await ensureJavaRuntime(
            configManager.paths,
            required,
            'auto',
            (p) => broadcastProgress(p),
            logger
        )
        broadcastProgress(null)
        broadcastState()
        return runtimeState.javaInfo
    })

    ipcMain.handle('support:open-logs', async () => {
        const target = fs.existsSync(configManager.paths.gameLogsDir)
            ? configManager.paths.gameLogsDir
            : configManager.paths.launcherLogsDir
        await shell.openPath(target)
        return { opened: target }
    })
    ipcMain.handle('support:open-instance', async () => {
        await shell.openPath(configManager.paths.instanceDir)
        return { opened: configManager.paths.instanceDir }
    })
    ipcMain.handle('support:export-bundle', async () => {
        const activeProfile = configManager.getActiveProfile()
        const defaultName = `yarposeop-${activeProfile.id}-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.zip`
        const res = await dialog.showSaveDialog(mainWindow, {
            title: '야르런처 진단 번들 내보내기 (자동 업로드되지 않습니다)',
            defaultPath: path.join(app.getPath('desktop'), defaultName),
            filters: [{ name: 'ZIP Archive', extensions: ['zip'] }]
        })
        if (res.canceled || !res.filePath) {
            return { canceled: true }
        }
        const out = exportDiagnosticBundle({
            destZipPath: res.filePath,
            paths: configManager.paths,
            installedState: configManager.getInstalledState(),
            javaInfo: runtimeState.javaInfo,
            launcherVersion: app.getVersion(),
            errorSummary: runtimeState.lastErrorSummary || runtimeState.blockingError
        })
        logger.info('Support', `Exported diagnostic bundle to ${out.destZipPath}`)
        return { canceled: false, ...out }
    })
    ipcMain.handle('support:open-url', async (_e, rawUrl) => {
        const parsed = new URL(rawUrl)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            throw new Error('Unsupported URL protocol')
        }
        await shell.openExternal(parsed.toString())
        return { ok: true }
    })

    ipcMain.handle('updater:check', async () => {
        try {
            const res = await autoUpdater.checkForUpdates()
            return { ok: true, version: res?.updateInfo?.version || null }
        } catch (err) {
            return { ok: false, error: err.message }
        }
    })
    ipcMain.handle('updater:install', () => {
        autoUpdater.quitAndInstall()
    })
}

function createMainWindow() {
    mainWindow = new BrowserWindow({
        width: 1180,
        height: 700,
        minWidth: 1020,
        minHeight: 620,
        title: APP_NAME,
        icon: getIconPath(),
        frame: false,
        backgroundColor: '#F6F7FB',
        webPreferences: {
            preload: path.join(__dirname, 'app', 'assets', 'js', 'yarposeop', 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false
        }
    })

    mainWindow.removeMenu()
    mainWindow.loadFile(path.join(__dirname, 'app', 'yarposeop.html'))
    mainWindow.on('closed', () => { mainWindow = null })
}

app.setAppUserModelId('kr.mcv.yar.launcher')

app.whenReady().then(() => {
    initServices()
    setupAutoUpdater()
    registerIpcHandlers()
    createMainWindow()

    // Periodic server status refresh every 45 seconds
    setInterval(() => {
        if (!runtimeState.installing && !runtimeState.updating && !runtimeState.verifying) {
            refreshMetadataAndStatus().catch(() => {})
        }
    }, 45000)
})

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
        app.quit()
    }
})

app.on('activate', () => {
    if (mainWindow === null) {
        createMainWindow()
    }
})
