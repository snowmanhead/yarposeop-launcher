'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const {
    DEFAULT_RELEASE_SERVICE_URL,
    DEFAULT_SUPPORT_URL,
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
        // Running outside Electron (e.g. automated Node tests)
    }
    return null
}

function encryptSecret(plain) {
    if (!plain) return null
    const ss = getElectronSafeStorage()
    if (ss) {
        return { enc: 'dpapi', value: ss.encryptString(String(plain)).toString('base64') }
    }
    return { enc: 'plain', value: String(plain) }
}

function decryptSecret(stored) {
    if (!stored) return null
    if (typeof stored === 'string') return stored
    if (stored.enc === 'dpapi') {
        const ss = getElectronSafeStorage()
        if (ss) {
            try {
                return ss.decryptString(Buffer.from(stored.value, 'base64'))
            } catch {
                return null
            }
        }
        return null
    }
    return stored.value || null
}

class YarConfigManager {
    constructor(customRoot) {
        this.paths = ensureRuntimeLayout(resolveRuntimePaths(customRoot || getDefaultDataRoot()))
        this.data = this._load()
    }

    _defaults() {
        const recMem = computeRecommendedMemoryMB()
        return {
            schemaVersion: 1,
            dataRoot: this.paths.root,
            releaseServiceUrl: DEFAULT_RELEASE_SERVICE_URL,
            supportUrl: DEFAULT_SUPPORT_URL,
            serverAddress: SERVER_HOST,
            serverPort: SERVER_PORT,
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
                onGameLaunch: 'minimize', // 'minimize' | 'hide' | 'keep'
                autoCheckUpdates: true,
                allowPrerelease: false
            },
            account: null,
            installedState: null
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
            // Auto-migrate legacy local dev default URL to the live GitHub HTTPS distribution URL
            if (parsed.releaseServiceUrl === 'http://127.0.0.1:8787') {
                parsed.releaseServiceUrl = def.releaseServiceUrl
            }
            if (parsed.supportUrl === 'https://yar.mcv.kr') {
                parsed.supportUrl = def.supportUrl
            }
            return {
                ...def,
                ...parsed,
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
        this._writeRaw(this.data)
    }

    setDataRoot(newRoot) {
        const nextPaths = ensureRuntimeLayout(resolveRuntimePaths(newRoot))
        this.paths = nextPaths
        this.data.dataRoot = nextPaths.root
        this.save()
        return this.paths
    }

    getPublicSettings() {
        const bounds = getSystemMemoryBoundsMB()
        return {
            dataRoot: this.paths.root,
            instanceDir: this.paths.instanceDir,
            releaseServiceUrl: this.data.releaseServiceUrl,
            supportUrl: this.data.supportUrl,
            serverAddress: this.data.serverAddress,
            serverPort: this.data.serverPort,
            memory: { ...this.data.memory, ...bounds },
            javaPath: this.data.javaPath,
            window: { ...this.data.window },
            launcherBehavior: { ...this.data.launcherBehavior },
            installedState: this.data.installedState,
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
        this.save()
        return this.getPublicAccount()
    }

    getDecryptedAccount() {
        const a = this.data.account
        if (!a) return null
        return {
            type: a.type,
            uuid: a.uuid,
            displayName: a.displayName,
            xuid: a.xuid || '',
            accessToken: decryptSecret(a.accessToken),
            expiresAt: a.expiresAt,
            microsoft: {
                access_token: decryptSecret(a.microsoft?.access_token),
                refresh_token: decryptSecret(a.microsoft?.refresh_token),
                expires_at: a.microsoft?.expires_at
            }
        }
    }

    getPublicAccount() {
        const a = this.data.account
        if (!a) return null
        return {
            type: a.type,
            uuid: a.uuid,
            displayName: a.displayName
        }
    }

    setInstalledState(state) {
        this.data.installedState = state
        this.save()
    }
}

module.exports = {
    YarConfigManager,
    computeRecommendedMemoryMB,
    getSystemMemoryBoundsMB
}
