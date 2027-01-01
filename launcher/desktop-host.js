'use strict'

/**
 * Smart-App-Control-Safe Desktop App Host for Yarposeop Launcher.
 *
 * Runs strictly on officially Authenticode-signed runtimes:
 * - node.exe (OpenJS Foundation)
 * - chrome.exe (Google LLC) or msedge.exe (Microsoft Corporation) in native `--app=` window mode
 * - javaw.exe (Microsoft / Eclipse Adoptium) for Minecraft & NeoForge
 *
 * Zero unsigned .exe/.dll binaries are executed, so Windows 11 Smart App Control allows it cleanly.
 */
const { execFile, spawn } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')

const pkg = require('./package.json')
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

const APP_DIR = path.join(__dirname, 'app')
const SESSION_TOKEN = crypto.randomBytes(24).toString('hex')
const HEADLESS_MODE = process.argv.includes('--headless')

const configManager = new YarConfigManager()
const logger = new YarLogger(configManager.paths.launcherLogsDir)
let syncManager = new SyncManager({ paths: configManager.paths, logger, allowInsecureHttp: false })
let neoforgeAdapter = new NeoForgeAdapter({ paths: configManager.paths, logger })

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

const sseClients = new Set()
let shutdownTimer = null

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
        appVersion: pkg.version,
        discordUrl: DISCORD_INVITE_URL,
        hostMode: 'signed-desktop',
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

function sendEvent(eventName, payload) {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of sseClients) {
        try { res.write(data) } catch {}
    }
}

function broadcastState() {
    sendEvent('state', getSnapshot())
}

function broadcastProgress(progress) {
    runtimeState.progress = progress
    sendEvent('progress', progress)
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

    const requiredJava = runtimeState.remoteManifest?.java || installed?.java || DEFAULT_JAVA_MAJOR
    runtimeState.javaInfo = await detectJavaRuntime(
        configManager.paths.runtimeDir,
        requiredJava,
        configManager.data.javaPath
    )

    try {
        const { pointer, manifest } = await syncManager.fetchVerifiedRelease(releaseUrl, activeProfile.channel || DEFAULT_CHANNEL)
        runtimeState.remotePointer = pointer
        runtimeState.remoteManifest = manifest
        runtimeState.offline = false
        runtimeState.offlineMessage = null
        runtimeState.blockingError = null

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

    try {
        runtimeState.news = await syncManager.fetchNews(releaseUrl)
    } catch {
        runtimeState.news = { updatedAt: null, items: [], links: [], unavailable: true }
    }

    const isStaticHost = activeProfile.id === 'debug' || /raw\.githubusercontent\.com|github\.io|r2\.dev|storage\.googleapis\.com/i.test(releaseUrl)
    let statusLoaded = false
    if (!isStaticHost) {
        try {
            runtimeState.serverStatus = await syncManager.fetchStatus(releaseUrl)
            statusLoaded = true
        } catch {}
    }

    if (!statusLoaded) {
        let maintenance = { active: false, title: '', message: '' }
        if (activeProfile.id === 'prod') {
            try {
                const m = await syncManager.fetchMaintenance(releaseUrl)
                if (m && typeof m === 'object') {
                    maintenance = { active: Boolean(m.active), title: m.title || '', message: m.message || '' }
                }
            } catch {}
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
    if (forceRepair) runtimeState.verifying = true
    else if (wasInstalled) runtimeState.updating = true
    else runtimeState.installing = true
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

        broadcastProgress({ stage: 'java', message: `Java ${manifest.java} (64-bit) 런타임 확인 중...`, percent: 8 })
        const javaInfo = await ensureJavaRuntime(
            configManager.paths,
            manifest.java,
            configManager.data.javaPath,
            (p) => broadcastProgress({ ...p, percent: Math.min(20, Math.round(8 + (p.percent || 0) * 0.12)) }),
            logger
        )
        runtimeState.javaInfo = javaInfo

        await neoforgeAdapter.prepareRuntime({
            mcVersion: manifest.minecraft,
            neoforgeVersion: manifest.neoforge,
            javaCliPath: javaInfo.cliPath,
            forceReinstall: forceRepair,
            server: activeProfile.id === 'debug' ? targetServer : (manifest.server || targetServer)
        }, (p) => broadcastProgress({ ...p, percent: Math.min(60, Math.round(20 + (p.percent || 0) * 0.40)) }))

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

    const account = await ensureFreshMicrosoftSession(configManager, logger)
    if (!account) {
        throw new Error('Microsoft 로그인 세션이 만료되었습니다. 다시 로그인해 주세요.')
    }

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

    runtimeState.gameRunning = true
    runtimeState.lastErrorSummary = null
    broadcastState()

    return neoforgeAdapter.launchGame({
        javaExecPath: javaInfo.path,
        mcVersion: installed.minecraft,
        neoforgeVersion: installed.neoforge,
        account,
        memory: configManager.data.memory,
        windowConfig: configManager.data.window,
        launcherVersion: pkg.version,
        onExit: (exitInfo) => {
            runtimeState.gameRunning = false
            if (exitInfo.crashed) {
                runtimeState.lastErrorSummary = exitInfo.summary
            }
            sendEvent('game', exitInfo)
            broadcastState()
        }
    })
}

function runPowerShellDialog(script) {
    return new Promise((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true }, (_err, stdout) => {
            const out = (stdout || '').trim()
            resolve(out || null)
        })
    })
}

function openWindowsTarget(target) {
    if (process.platform === 'win32') {
        spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -FilePath $env:YAR_OPEN_TARGET'], {
            env: { ...process.env, YAR_OPEN_TARGET: String(target) },
            windowsHide: true,
            detached: true,
            stdio: 'ignore'
        }).unref()
    }
}

function getFreeLocalPort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer()
        srv.listen(0, '127.0.0.1', () => {
            const p = srv.address().port
            srv.close(() => resolve(p))
        })
        srv.on('error', reject)
    })
}

let msLoginActive = false

/**
 * Open a clean 520x660 native Microsoft OAuth popup window using signed Edge/Chrome --app mode
 * and automatically capture the nativeclient ?code=... redirect without any manual URL copy-paste.
 */
async function performInteractiveMicrosoftLogin() {
    if (msLoginActive) {
        throw new Error('Microsoft 로그인 창이 이미 열려 있습니다.')
    }
    const browser = findSignedBrowserExecutable()
    if (!browser) {
        throw new Error('Microsoft Edge 또는 Google Chrome을 찾을 수 없습니다.')
    }

    msLoginActive = true
    const debugPort = await getFreeLocalPort()
    const oauthProfileDir = path.join(configManager.paths.launcherDir, 'oauth-window-profile')
    fs.mkdirSync(oauthProfileDir, { recursive: true })

    const REDIRECT_PREFIX = 'https://login.microsoftonline.com/common/oauth2/nativeclient?'
    const authUrl = `https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize?prompt=select_account&client_id=${encodeURIComponent(AZURE_CLIENT_ID)}&response_type=code&scope=XboxLive.signin%20offline_access&redirect_uri=https://login.microsoftonline.com/common/oauth2/nativeclient`

    return new Promise((resolve, reject) => {
        let settled = false
        let codeCaptured = false
        const child = spawn(browser, [
            `--app=${authUrl}`,
            `--user-data-dir=${oauthProfileDir}`,
            `--remote-debugging-port=${debugPort}`,
            '--window-size=520,660',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-extensions'
        ], { stdio: 'ignore' })

        let pollTimer = null
        let timeoutTimer = null

        const cleanup = () => {
            msLoginActive = false
            if (pollTimer) clearInterval(pollTimer)
            if (timeoutTimer) clearTimeout(timeoutTimer)
            try {
                if (child && !child.killed) {
                    if (process.platform === 'win32' && child.pid) {
                        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
                    } else {
                        child.kill()
                    }
                }
            } catch {}
        }

        const finishOk = (val) => {
            if (settled) return
            settled = true
            cleanup()
            resolve(val)
        }

        const finishErr = (err) => {
            if (settled) return
            settled = true
            cleanup()
            reject(err)
        }

        child.on('error', (err) => finishErr(new Error(`로그인 창 실행 실패: ${err.message}`)))
        child.on('exit', () => {
            if (!settled && !codeCaptured) {
                finishErr(new Error('Microsoft 로그인이 취소되었습니다.'))
            }
        })

        // Timeout after 5 minutes
        timeoutTimer = setTimeout(() => {
            finishErr(new Error('Microsoft 로그인 시간이 초과되었습니다. 다시 시도해 주세요.'))
        }, 5 * 60 * 1000)

        pollTimer = setInterval(async () => {
            if (settled) return
            try {
                const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`)
                if (!res.ok) return
                const targets = await res.json()
                const hit = targets.find((t) => typeof t.url === 'string' && t.url.startsWith(REDIRECT_PREFIX))
                if (!hit) return

                // Stop polling immediately while exchanging OAuth code
                codeCaptured = true
                clearInterval(pollTimer)
                pollTimer = null
                try {
                    if (process.platform === 'win32' && child.pid) {
                        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
                    } else {
                        child.kill()
                    }
                } catch {}

                const params = new URL(hit.url).searchParams
                const code = params.get('code')
                const errDesc = params.get('error_description') || params.get('error')
                if (errDesc || !code) {
                    return finishErr(new Error(errDesc || 'Microsoft 인증 코드를 받지 못했습니다.'))
                }

                const account = await exchangeMicrosoftCode(code, false)
                const pub = configManager.setMicrosoftAccount(account)
                logger.info('MsAuth', `Signed in Microsoft account: ${pub.displayName}`)
                broadcastState()
                finishOk(pub)
            } catch {
                // Browser still booting or closed; continue polling until exit
            }
        }, 250)
    })
}

function findSignedBrowserExecutable() {
    const candidates = [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
    ]
    for (const c of candidates) {
        if (c && fs.existsSync(c)) return c
    }
    return null
}

function contentTypeFor(filePath) {
    const ext = path.extname(filePath).toLowerCase()
    switch (ext) {
        case '.html': return 'text/html; charset=utf-8'
        case '.css': return 'text/css; charset=utf-8'
        case '.js': return 'application/javascript; charset=utf-8'
        case '.png': return 'image/png'
        case '.jpg':
        case '.jpeg': return 'image/jpeg'
        case '.svg': return 'image/svg+xml'
        case '.ico': return 'image/x-icon'
        default: return 'application/octet-stream'
    }
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim()
            if (!raw) return resolve({})
            try { resolve(JSON.parse(raw)) } catch (err) { reject(err) }
        })
        req.on('error', reject)
    })
}

function sendJson(res, status, obj) {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8')
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': buf.length,
        'Cache-Control': 'no-store'
    })
    res.end(buf)
}

function createDesktopServer() {
    const server = http.createServer(async (req, res) => {
        try {
            const urlObj = new URL(req.url, 'http://127.0.0.1')
            const pathname = urlObj.pathname

            // Serve main HTML with injected web-bridge & favicon
            if (pathname === '/' || pathname === '/yarposeop.html') {
                let html = fs.readFileSync(path.join(APP_DIR, 'yarposeop.html'), 'utf8')
                html = html.replace(
                    '<script src="./assets/js/renderer/yarposeop-ui.js"></script>',
                    '<script src="./assets/js/renderer/web-bridge.js"></script>\n    <script src="./assets/js/renderer/yarposeop-ui.js"></script>'
                )
                const buf = Buffer.from(html, 'utf8')
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': buf.length })
                res.end(buf)
                return
            }

            // Static assets under launcher/app/assets
            if (pathname.startsWith('/assets/')) {
                const rel = path.normalize(decodeURIComponent(pathname.slice(1)))
                const full = path.resolve(APP_DIR, rel)
                if (!full.startsWith(path.resolve(APP_DIR)) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
                    res.writeHead(404)
                    res.end('Not found')
                    return
                }
                res.writeHead(200, { 'Content-Type': contentTypeFor(full), 'Cache-Control': 'no-cache' })
                fs.createReadStream(full).pipe(res)
                return
            }

            // Authenticated API routes (localhost + per-session token required)
            if (pathname.startsWith('/api/')) {
                const token = req.headers['x-yar-token'] || urlObj.searchParams.get('token')
                if (token !== SESSION_TOKEN) {
                    sendJson(res, 403, { error: 'Forbidden' })
                    return
                }

                if (pathname === '/api/events') {
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-cache',
                        'Connection': 'keep-alive'
                    })
                    res.write(`event: ready\ndata: {}\n\n`)
                    sseClients.add(res)
                    if (shutdownTimer) {
                        clearTimeout(shutdownTimer)
                        shutdownTimer = null
                    }
                    req.on('close', () => {
                        sseClients.delete(res)
                        if (!HEADLESS_MODE && sseClients.size === 0 && !runtimeState.gameRunning) {
                            shutdownTimer = setTimeout(() => {
                                if (sseClients.size === 0 && !runtimeState.gameRunning) {
                                    process.exit(0)
                                }
                            }, 5000)
                        }
                    })
                    return
                }

                const body = req.method === 'POST' ? await readJsonBody(req) : {}

                if (pathname === '/api/bootstrap' || pathname === '/api/refresh') {
                    return sendJson(res, 200, await refreshMetadataAndStatus())
                }
                if (pathname === '/api/profile/select') {
                    return sendJson(res, 200, await switchProfile(body.profileId))
                }
                if (pathname === '/api/install-or-update') {
                    return sendJson(res, 200, await runInstallOrUpdate({ forceRepair: false }))
                }
                if (pathname === '/api/verify-repair') {
                    return sendJson(res, 200, await runInstallOrUpdate({ forceRepair: true }))
                }
                if (pathname === '/api/launch') {
                    return sendJson(res, 200, await handleLaunchGame())
                }
                if (pathname === '/api/reset') {
                    if (runtimeState.gameRunning) throw new Error('게임 실행 중에는 인스턴스를 초기화할 수 없습니다.')
                    syncManager.resetInstance({ preserveSaves: body.preserveSaves !== false })
                    configManager.setInstalledState(null)
                    runtimeState.isInstalled = false
                    runtimeState.integrityVerified = false
                    runtimeState.blockingError = null
                    broadcastState()
                    return sendJson(res, 200, { ok: true })
                }
                if (pathname === '/api/auth/login') {
                    const pub = await performInteractiveMicrosoftLogin()
                    return sendJson(res, 200, pub)
                }
                if (pathname === '/api/auth/logout') {
                    configManager.setMicrosoftAccount(null)
                    broadcastState()
                    return sendJson(res, 200, { ok: true })
                }
                if (pathname === '/api/settings' && req.method === 'GET') {
                    return sendJson(res, 200, configManager.getPublicSettings())
                }
                if (pathname === '/api/settings' && req.method === 'POST') {
                    const updated = configManager.updateSettings(body)
                    syncManager = new SyncManager({ paths: configManager.paths, logger })
                    neoforgeAdapter = new NeoForgeAdapter({ paths: configManager.paths, logger })
                    broadcastState()
                    return sendJson(res, 200, updated)
                }
                if (pathname === '/api/pick-dir') {
                    const selected = await runPowerShellDialog(
                        'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = "야르런처 데이터 폴더 선택"; if($d.ShowDialog() -eq "OK"){ $d.SelectedPath }'
                    )
                    return sendJson(res, 200, { path: selected })
                }
                if (pathname === '/api/pick-java') {
                    const selected = await runPowerShellDialog(
                        'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Filter = "Java Executable (*.exe)|*.exe"; if($d.ShowDialog() -eq "OK"){ $d.FileName }'
                    )
                    return sendJson(res, 200, { path: selected })
                }
                if (pathname === '/api/java/detect') {
                    const required = runtimeState.remoteManifest?.java || DEFAULT_JAVA_MAJOR
                    runtimeState.javaInfo = await detectJavaRuntime(configManager.paths.runtimeDir, required, configManager.data.javaPath)
                    broadcastState()
                    return sendJson(res, 200, runtimeState.javaInfo)
                }
                if (pathname === '/api/java/install') {
                    const required = runtimeState.remoteManifest?.java || DEFAULT_JAVA_MAJOR
                    runtimeState.javaInfo = await ensureJavaRuntime(configManager.paths, required, 'auto', (p) => broadcastProgress(p), logger)
                    broadcastProgress(null)
                    broadcastState()
                    return sendJson(res, 200, runtimeState.javaInfo)
                }
                if (pathname === '/api/support/open-logs') {
                    const target = fs.existsSync(configManager.paths.gameLogsDir) ? configManager.paths.gameLogsDir : configManager.paths.launcherLogsDir
                    openWindowsTarget(target)
                    return sendJson(res, 200, { opened: target })
                }
                if (pathname === '/api/support/open-instance') {
                    openWindowsTarget(configManager.paths.instanceDir)
                    return sendJson(res, 200, { opened: configManager.paths.instanceDir })
                }
                if (pathname === '/api/support/export-bundle') {
                    const activeProfile = configManager.getActiveProfile()
                    const defaultName = `yarposeop-${activeProfile.id}-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.zip`
                    const desktop = path.join(os.homedir(), 'Desktop')
                    const savePath = await runPowerShellDialog(
                        `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.SaveFileDialog; $d.InitialDirectory = '${desktop.replace(/'/g, "''")}'; $d.FileName = '${defaultName}'; $d.Filter = 'ZIP Archive (*.zip)|*.zip'; if($d.ShowDialog() -eq 'OK'){ $d.FileName }`
                    )
                    if (!savePath) return sendJson(res, 200, { canceled: true })
                    const out = exportDiagnosticBundle({
                        destZipPath: savePath,
                        paths: configManager.paths,
                        installedState: configManager.getInstalledState(),
                        javaInfo: runtimeState.javaInfo,
                        launcherVersion: pkg.version,
                        errorSummary: runtimeState.lastErrorSummary || runtimeState.blockingError
                    })
                    return sendJson(res, 200, { canceled: false, ...out })
                }
                if (pathname === '/api/support/open-url') {
                    const parsed = new URL(body.url)
                    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                        throw new Error('Unsupported URL protocol')
                    }
                    openWindowsTarget(parsed.toString())
                    return sendJson(res, 200, { ok: true })
                }
                if (pathname === '/api/updater/check') {
                    return sendJson(res, 200, { ok: true, version: pkg.version })
                }

                return sendJson(res, 404, { error: 'Unknown API endpoint' })
            }

            res.writeHead(404)
            res.end('Not found')
        } catch (err) {
            logger.error('DesktopHost', 'API error', err)
            sendJson(res, 500, { error: err.message || 'Internal error' })
        }
    })

    return server
}

function start() {
    const server = createDesktopServer()
    server.listen(0, '127.0.0.1', () => {
        const port = server.address().port
        const appUrl = `http://127.0.0.1:${port}/?token=${SESSION_TOKEN}`
        logger.info('DesktopHost', `${APP_NAME} v${pkg.version} running on http://127.0.0.1:${port} (signed runtime mode)`)

        setInterval(() => {
            if (!runtimeState.installing && !runtimeState.updating && !runtimeState.verifying) {
                refreshMetadataAndStatus().catch(() => {})
            }
        }, 45000)

        if (HEADLESS_MODE) {
            console.log(`YAR_HOST_URL=${appUrl}`)
            return
        }

        const browser = findSignedBrowserExecutable()
        if (browser) {
            const profileDir = path.join(configManager.paths.launcherDir, 'app-window-profile')
            fs.mkdirSync(profileDir, { recursive: true })
            const child = spawn(browser, [
                `--app=${appUrl}`,
                `--user-data-dir=${profileDir}`,
                '--window-size=1180,720',
                '--no-first-run',
                '--no-default-browser-check'
            ], { detached: false, stdio: 'ignore' })
            child.on('exit', () => {
                if (!runtimeState.gameRunning) {
                    setTimeout(() => {
                        if (sseClients.size === 0 && !runtimeState.gameRunning) process.exit(0)
                    }, 1500)
                }
            })
        } else {
            openWindowsTarget(appUrl)
        }
    })
}

if (require.main === module) {
    start()
}

module.exports = { createDesktopServer }
