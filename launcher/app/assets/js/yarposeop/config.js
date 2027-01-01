'use strict'

const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const {
    DEFAULT_RELEASE_SERVICE_URL,
    DEFAULT_SUPPORT_URL,
    PROFILES,
    getProfileMeta,
    SERVER_HOST,
    SERVER_PORT
} = require('./constants')
const { getDefaultDataRoot, resolveRuntimePaths, ensureRuntimeLayout } = require('./paths')

function computeRecommendedMemoryMB() {
    const totalGB = Math.floor(os.totalmem() / (1024 * 1024 * 1024))
    if (totalGB >= 16) return { minMB: 4096, maxMB: 6144 }
    if (totalGB >= 12) return { minMB: 3072, maxMB: 5120 }
    if (totalGB >= 8) return { minMB: 2048, maxMB: 4096 }
    return { minMB: 2048, maxMB: 3072 }
}

function getSystemMemoryBoundsMB() {
    const totalMB = Math.floor(os.totalmem() / (1024 * 1024))
    const maxAllowed = Math.max(2048, Math.min(16384, Math.floor((totalMB - 2048) / 512) * 512))
    return { totalMB, minAllowed: 2048, maxAllowed }
}

function getElectronSafeStorage() {
    try {
        const electron = require('electron')
        if (electron && electron.safeStorage && electron.safeStorage.isEncryptionAvailable()) {
            return electron.safeStorage
        }
    } catch {
        // Running outside Electron (desktop-host.js / tests)
    }
    return null
}

function winDpapiProtect(plainText) {
    if (process.platform !== 'win32') return null
    try {
        const b64In = Buffer.from(String(plainText), 'utf8').toString('base64')
        const ps = [
            'Add-Type -AssemblyName System.Security;',
            '$bytes = [Convert]::FromBase64String($env:YAR_DPAPI_IN);',
            '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
            '[Console]::Write([Convert]::ToBase64String($enc))'
        ].join(' ')
        const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
            env: { ...process.env, YAR_DPAPI_IN: b64In },
            windowsHide: true,
            encoding: 'utf8',
            timeout: 10000
        }).trim()
        return out || null
    } catch {
        return null
    }
}

function winDpapiUnprotect(cipherB64) {
    if (process.platform !== 'win32') return null
    try {
        const ps = [
            'Add-Type -AssemblyName System.Security;',
            '$bytes = [Convert]::FromBase64String($env:YAR_DPAPI_IN);',
            '$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
            '[Console]::Write([System.Text.Encoding]::UTF8.GetString($dec))'
        ].join(' ')
        const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], {
            env: { ...process.env, YAR_DPAPI_IN: String(cipherB64) },
            windowsHide: true,
            encoding: 'utf8',
            timeout: 10000
        })
        return out || null
    } catch {
        return null
    }
}

function encryptSecret(plain) {
    if (!plain) return null
    const winEnc = winDpapiProtect(plain)
    if (winEnc) return { enc: 'win-dpapi', value: winEnc }
    const ss = getElectronSafeStorage()
    if (ss) return { enc: 'dpapi', value: ss.encryptString(String(plain)).toString('base64') }
    return { enc: 'plain', value: String(plain) }
}

function decryptSecret(stored) {
    if (!stored) return null
    if (typeof stored === 'string') return stored
    if (stored.enc === 'win-dpapi') return winDpapiUnprotect(stored.value)
    if (stored.enc === 'dpapi') {
        const ss = getElectronSafeStorage()
        if (ss) {
            try { return ss.decryptString(Buffer.from(stored.value, 'base64')) } catch { return null }
        }
        return null
    }
    return stored.value || null
}

class YarConfigManager {
    constructor(customRoot) {
        this._rootDir = path.resolve(customRoot || getDefaultDataRoot())
        this.paths = ensureRuntimeLayout(resolveRuntimePaths(this._rootDir, 'prod'))
        this._decryptedAccountCache = undefined
        this.data = this._load()
        // Re-resolve active profile paths after loading saved selectedProfile
        this.paths = ensureRuntimeLayout(resolveRuntimePaths(this.data.dataRoot || this._rootDir, this.data.selectedProfile))
    }

    _defaults() {
        const recMem = computeRecommendedMemoryMB()
        return {
            schemaVersion: 2,
            dataRoot: this._rootDir,
            selectedProfile: 'prod',
            releaseServiceUrl: DEFAULT_RELEASE_SERVICE_URL,
            supportUrl: DEFAULT_SUPPORT_URL,
            serverAddress: SERVER_HOST,
            serverPort: SERVER_PORT,
            profileServers: {
                prod: { host: PROFILES.prod.defaultServerHost, port: PROFILES.prod.defaultServerPort },
                debug: { host: PROFILES.debug.defaultServerHost, port: PROFILES.debug.defaultServerPort }
            },
            memory: {
                minMB: recMem.minMB,
                maxMB: recMem.maxMB
            },
            javaPath: 'auto',
            window: {
                width: 1280,
                height: 720,
                fullscreen: false
            },
            launcherBehavior: {
                onGameLaunch: 'minimize',
                autoCheckUpdates: true,
                allowPrerelease: false
            },
            account: null,
            installedState: null,
            installedStates: {
                prod: null,
                debug: null
            }
        }
    }

    _load() {
        const def = this._defaults()
        if (!fs.existsSync(this.paths.settingsPath)) {
            this._writeRaw(def)
            return def
        }
        try {
            const parsed = JSON.parse(fs.readFileSync(this.paths.settingsPath, 'utf8'))
            if (parsed.releaseServiceUrl === 'http://127.0.0.1:8787') {
                parsed.releaseServiceUrl = def.releaseServiceUrl
            }
            if (parsed.supportUrl === 'https://yar.mcv.kr') {
                parsed.supportUrl = def.supportUrl
            }

            // Migrate legacy single installedState -> installedStates.prod seamlessly
            const installedStates = {
                prod: parsed.installedStates?.prod ?? parsed.installedState ?? null,
                debug: parsed.installedStates?.debug ?? null
            }
            // Player launcher always defaults to production ('prod')
            const selectedProfile = 'prod'
            const profileServers = {
                prod: {
                    host: parsed.profileServers?.prod?.host || parsed.serverAddress || PROFILES.prod.defaultServerHost,
                    port: Number(parsed.profileServers?.prod?.port || parsed.serverPort || PROFILES.prod.defaultServerPort)
                },
                debug: {
                    host: parsed.profileServers?.debug?.host || PROFILES.debug.defaultServerHost,
                    port: Number(parsed.profileServers?.debug?.port || PROFILES.debug.defaultServerPort)
                }
            }

            return {
                ...def,
                ...parsed,
                schemaVersion: 2,
                selectedProfile,
                profileServers,
                installedStates,
                installedState: installedStates[selectedProfile],
                memory: { ...def.memory, ...(parsed.memory || {}) },
                window: { ...def.window, ...(parsed.window || {}) },
                launcherBehavior: { ...def.launcherBehavior, ...(parsed.launcherBehavior || {}) }
            }
        } catch {
            this._writeRaw(def)
            return def
        }
    }

    _writeRaw(obj) {
        fs.mkdirSync(path.dirname(this.paths.settingsPath), { recursive: true })
        const tmp = `${this.paths.settingsPath}.tmp`
        fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
        fs.renameSync(tmp, this.paths.settingsPath)
    }

    save() {
        // Keep legacy installedState mirrored to prod for backward compatibility
        this.data.installedState = this.data.installedStates.prod
        this._writeRaw(this.data)
    }

    getActiveProfile() {
        return getProfileMeta(this.data.selectedProfile)
    }

    getProfileServer(profileId = this.data.selectedProfile) {
        const meta = getProfileMeta(profileId)
        const saved = this.data.profileServers?.[meta.id]
        return {
            name: meta.serverName,
            host: saved?.host || meta.defaultServerHost,
            port: Number(saved?.port || meta.defaultServerPort)
        }
    }

    getInstalledState(profileId = this.data.selectedProfile) {
        const meta = getProfileMeta(profileId)
        return this.data.installedStates?.[meta.id] || null
    }

    setInstalledState(state, profileId = this.data.selectedProfile) {
        const meta = getProfileMeta(profileId)
        if (!this.data.installedStates) this.data.installedStates = { prod: null, debug: null }
        this.data.installedStates[meta.id] = state
        this.save()
    }

    setSelectedProfile(profileId) {
        const meta = getProfileMeta(profileId)
        this.data.selectedProfile = meta.id
        this.paths = ensureRuntimeLayout(resolveRuntimePaths(this.data.dataRoot || this._rootDir, meta.id))
        this.save()
        return { profile: meta, paths: this.paths }
    }

    setDataRoot(newRoot) {
        const nextPaths = ensureRuntimeLayout(resolveRuntimePaths(newRoot, this.data.selectedProfile))
        this._rootDir = nextPaths.root
        this.paths = nextPaths
        this.data.dataRoot = nextPaths.root
        this.save()
        return this.paths
    }

    getPublicSettings() {
        const bounds = getSystemMemoryBoundsMB()
        const activeProfile = this.getActiveProfile()
        const activeServer = this.getProfileServer(activeProfile.id)
        return {
            dataRoot: this.paths.root,
            instanceDir: this.paths.instanceDir,
            selectedProfile: activeProfile.id,
            activeProfile,
            profiles: Object.values(PROFILES).map((p) => ({
                ...p,
                server: this.getProfileServer(p.id),
                installedState: this.getInstalledState(p.id)
            })),
            profileServers: {
                prod: { ...this.getProfileServer('prod') },
                debug: { ...this.getProfileServer('debug') }
            },
            releaseServiceUrl: this.data.releaseServiceUrl,
            supportUrl: this.data.supportUrl,
            serverAddress: activeServer.host,
            serverPort: activeServer.port,
            memory: { ...this.data.memory, ...bounds },
            javaPath: this.data.javaPath,
            window: { ...this.data.window },
            launcherBehavior: { ...this.data.launcherBehavior },
            installedState: this.getInstalledState(activeProfile.id),
            installedStates: { ...this.data.installedStates },
            account: this.getPublicAccount()
        }
    }

    updateSettings(patch = {}) {
        if (typeof patch.releaseServiceUrl === 'string' && patch.releaseServiceUrl.trim()) {
            this.data.releaseServiceUrl = patch.releaseServiceUrl.trim().replace(/\/+$/, '')
        }
        if (typeof patch.javaPath === 'string' && patch.javaPath.trim()) {
            this.data.javaPath = patch.javaPath.trim()
        }
        if (patch.debugServer) {
            const host = typeof patch.debugServer.host === 'string' && patch.debugServer.host.trim()
                ? patch.debugServer.host.trim()
                : this.data.profileServers.debug.host
            const port = Math.max(1, Math.min(65535, Number(patch.debugServer.port) || this.data.profileServers.debug.port))
            this.data.profileServers.debug = { host, port }
        }
        if (patch.memory) {
            const bounds = getSystemMemoryBoundsMB()
            const maxMB = Math.max(bounds.minAllowed, Math.min(bounds.maxAllowed, Number(patch.memory.maxMB) || this.data.memory.maxMB))
            const minMB = Math.max(1024, Math.min(maxMB, Number(patch.memory.minMB) || this.data.memory.minMB))
            this.data.memory = { minMB, maxMB }
        }
        if (patch.window) {
            this.data.window = {
                width: Math.max(640, Number(patch.window.width) || this.data.window.width),
                height: Math.max(480, Number(patch.window.height) || this.data.window.height),
                fullscreen: Boolean(patch.window.fullscreen)
            }
        }
        if (patch.launcherBehavior) {
            const allowedModes = new Set(['minimize', 'hide', 'keep'])
            this.data.launcherBehavior = {
                onGameLaunch: allowedModes.has(patch.launcherBehavior.onGameLaunch)
                    ? patch.launcherBehavior.onGameLaunch
                    : this.data.launcherBehavior.onGameLaunch,
                autoCheckUpdates: patch.launcherBehavior.autoCheckUpdates !== undefined
                    ? Boolean(patch.launcherBehavior.autoCheckUpdates)
                    : this.data.launcherBehavior.autoCheckUpdates,
                allowPrerelease: patch.launcherBehavior.allowPrerelease !== undefined
                    ? Boolean(patch.launcherBehavior.allowPrerelease)
                    : this.data.launcherBehavior.allowPrerelease
            }
        }
        if (typeof patch.dataRoot === 'string' && patch.dataRoot.trim() && path.resolve(patch.dataRoot) !== this.paths.root) {
            this.setDataRoot(patch.dataRoot.trim())
            return this.getPublicSettings()
        }
        this.save()
        return this.getPublicSettings()
    }

    setMicrosoftAccount(acct) {
        if (!acct) {
            this.data.account = null
            this._decryptedAccountCache = null
            this.save()
            return null
        }
        this.data.account = {
            type: 'microsoft',
            uuid: acct.uuid,
            displayName: acct.displayName,
            xuid: acct.xuid || '',
            accessToken: encryptSecret(acct.accessToken),
            expiresAt: acct.expiresAt,
            microsoft: {
                access_token: encryptSecret(acct.microsoft.access_token),
                refresh_token: encryptSecret(acct.microsoft.refresh_token),
                expires_at: acct.microsoft.expires_at
            }
        }
        this._decryptedAccountCache = {
            type: 'microsoft',
            uuid: acct.uuid,
            displayName: acct.displayName,
            xuid: acct.xuid || '',
            accessToken: acct.accessToken,
            expiresAt: acct.expiresAt,
            microsoft: {
                access_token: acct.microsoft.access_token,
                refresh_token: acct.microsoft.refresh_token,
                expires_at: acct.microsoft.expires_at
            }
        }
        this.save()
        return this.getPublicAccount()
    }

    getDecryptedAccount() {
        if (this._decryptedAccountCache !== undefined) return this._decryptedAccountCache
        const a = this.data.account
        if (!a) {
            this._decryptedAccountCache = null
            return null
        }
        const accessToken = decryptSecret(a.accessToken)
        const msAccess = decryptSecret(a.microsoft?.access_token)
        const msRefresh = decryptSecret(a.microsoft?.refresh_token)
        if (!accessToken && !msRefresh) {
            this._decryptedAccountCache = null
            return null
        }
        const decrypted = {
            type: a.type,
            uuid: a.uuid,
            displayName: a.displayName,
            xuid: a.xuid || '',
            accessToken,
            expiresAt: a.expiresAt,
            microsoft: {
                access_token: msAccess,
                refresh_token: msRefresh,
                expires_at: a.microsoft?.expires_at
            }
        }
        this._decryptedAccountCache = decrypted
        if (a.accessToken?.enc === 'dpapi' && process.platform === 'win32') {
            try { this.setMicrosoftAccount(decrypted) } catch {}
        }
        return decrypted
    }

    getPublicAccount() {
        const acct = this.getDecryptedAccount()
        if (!acct) return null
        return {
            type: acct.type,
            uuid: acct.uuid,
            displayName: acct.displayName
        }
    }
}

module.exports = {
    YarConfigManager,
    computeRecommendedMemoryMB,
    getSystemMemoryBoundsMB
}
