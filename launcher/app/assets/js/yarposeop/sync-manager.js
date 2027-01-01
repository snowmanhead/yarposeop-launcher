'use strict'

const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const https = require('https')
const path = require('path')
const { verifyDocument, hashFileSha256 } = require('./core/crypto')
const { validateManifestPath, validateArtifactUrl } = require('./core/path-safety')
const { validateChannelPointer, validateManifestSchema } = require('./core/schema')
const { PUBLIC_KEY_PEM, DEFAULT_CHANNEL } = require('./constants')
const { ensureResourcePacksEnabled } = require('./neoforge-adapter')

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms))
}

/**
 * Fetch JSON over HTTPS (or localhost HTTP for dev/test).
 */
function fetchJson(urlStr, options = {}) {
    const timeoutMs = options.timeoutMs || 15000
    validateArtifactUrl(urlStr, options)

    return new Promise((resolve, reject) => {
        const parsed = new URL(urlStr)
        const client = parsed.protocol === 'https:' ? https : http
        const req = client.get(parsed, {
            headers: {
                'User-Agent': 'YarposeopLauncher/1.0',
                'Accept': 'application/json'
            }
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume()
                const next = new URL(res.headers.location, parsed).toString()
                return resolve(fetchJson(next, options))
            }
            const chunks = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
                const raw = Buffer.concat(chunks)
                if (res.statusCode !== 200) {
                    return reject(new Error(`HTTP ${res.statusCode} while fetching ${urlStr}`))
                }
                try {
                    const text = raw.toString('utf8')
                    const data = JSON.parse(text)
                    const sha256 = crypto.createHash('sha256').update(raw).digest('hex')
                    resolve({ data, raw, sha256 })
                } catch (err) {
                    reject(new Error(`Invalid JSON from ${urlStr}: ${err.message}`))
                }
            })
        })
        req.on('error', (err) => reject(err))
        req.setTimeout(timeoutMs, () => req.destroy(new Error(`Request timed out: ${urlStr}`)))
    })
}

/**
 * Download a file to a temporary path (never overwriting an existing valid file directly).
 */
function downloadToTempFile(urlStr, tmpFilePath, options = {}, onChunk) {
    validateArtifactUrl(urlStr, options)
    const timeoutMs = options.timeoutMs || 45000

    return new Promise((resolve, reject) => {
        const parsed = new URL(urlStr)
        const client = parsed.protocol === 'https:' ? https : http
        const req = client.get(parsed, {
            headers: { 'User-Agent': 'YarposeopLauncher/1.0' }
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume()
                const next = new URL(res.headers.location, parsed).toString()
                return resolve(downloadToTempFile(next, tmpFilePath, options, onChunk))
            }
            if (res.statusCode !== 200) {
                res.resume()
                return reject(new Error(`Download failed with HTTP ${res.statusCode}: ${urlStr}`))
            }
            fs.mkdirSync(path.dirname(tmpFilePath), { recursive: true })
            const ws = fs.createWriteStream(tmpFilePath)
            let bytes = 0
            res.on('data', (chunk) => {
                bytes += chunk.length
                if (onChunk) onChunk(chunk.length, bytes)
            })
            res.on('error', (err) => {
                ws.destroy()
                try { fs.unlinkSync(tmpFilePath) } catch {}
                reject(err)
            })
            ws.on('error', (err) => {
                try { fs.unlinkSync(tmpFilePath) } catch {}
                reject(err)
            })
            ws.on('finish', () => {
                ws.close(() => resolve({ bytes, tmpFilePath }))
            })
            res.pipe(ws)
        })
        req.on('error', (err) => {
            try { fs.unlinkSync(tmpFilePath) } catch {}
            reject(err)
        })
        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`Download timed out: ${urlStr}`))
        })
    })
}

/**
 * Download with retries + strict byte-size & SHA-256 verification before atomic promotion (PDF p.7 Safe Update Rules).
 */
async function downloadVerifiedArtifact(entry, destPath, cacheTmpDir, options = {}, onBytes) {
    const maxRetries = options.maxRetries ?? 3
    let lastError = null

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const tmpName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.part`
        const tmpPath = path.join(cacheTmpDir, tmpName)
        try {
            await downloadToTempFile(entry.url, tmpPath, options, onBytes)
            const { sha256, size } = await hashFileSha256(tmpPath)

            if (size !== entry.size) {
                throw new Error(`Size mismatch for ${entry.path}: expected ${entry.size} bytes, got ${size} bytes.`)
            }
            if (sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
                throw new Error(`SHA-256 hash mismatch for ${entry.path}: expected ${entry.sha256}, got ${sha256}.`)
            }

            // Atomic promotion ONLY after both size and SHA-256 pass
            fs.mkdirSync(path.dirname(destPath), { recursive: true })
            if (fs.existsSync(destPath)) {
                const backupPath = `${destPath}.old.${Date.now()}`
                fs.renameSync(destPath, backupPath)
                try {
                    fs.renameSync(tmpPath, destPath)
                    try { fs.unlinkSync(backupPath) } catch {}
                } catch (moveErr) {
                    // Restore original valid file if promotion fails
                    try { fs.renameSync(backupPath, destPath) } catch {}
                    throw moveErr
                }
            } else {
                fs.renameSync(tmpPath, destPath)
            }
            return { verified: true, attempts: attempt }
        } catch (err) {
            lastError = err
            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch {}
            if (attempt < maxRetries) {
                await sleep(400 * attempt)
            }
        }
    }
    throw lastError || new Error(`Failed to download ${entry.path}`)
}

class SyncManager {
    constructor(options) {
        this.paths = options.paths
        this.logger = options.logger
        this.publicKeyPem = options.publicKeyPem || PUBLIC_KEY_PEM
        this.allowInsecureHttp = Boolean(options.allowInsecureHttp)
    }

    /**
     * Fetch and cryptographically verify stable channel pointer + immutable release manifest.
     */
    async fetchVerifiedRelease(releaseServiceUrl, channel = DEFAULT_CHANNEL) {
        const base = releaseServiceUrl.replace(/\/+$/, '')
        const channelUrl = `${base}/channels/${encodeURIComponent(channel)}.json`
        const fetchOpts = { allowInsecureHttp: this.allowInsecureHttp }

        const { data: pointer } = await fetchJson(channelUrl, fetchOpts)
        const ptrSig = verifyDocument(pointer, this.publicKeyPem)
        if (!ptrSig.valid) {
            throw new Error(`채널 포인터 서명 검증 실패: ${ptrSig.reason}`)
        }
        validateChannelPointer(pointer, fetchOpts)

        const { data: manifest, sha256: actualManifestSha } = await fetchJson(pointer.manifestUrl, fetchOpts)
        if (actualManifestSha.toLowerCase() !== pointer.manifestSha256.toLowerCase()) {
            throw new Error(
                `매니페스트 해시 불일치: 기대값=${pointer.manifestSha256}, 실제값=${actualManifestSha}`
            )
        }
        const manifestSig = verifyDocument(manifest, this.publicKeyPem)
        if (!manifestSig.valid) {
            throw new Error(`릴리즈 매니페스트 서명 검증 실패: ${manifestSig.reason}`)
        }
        validateManifestSchema(manifest, fetchOpts)

        if (manifest.release !== pointer.release) {
            throw new Error(`채널 포인터(${pointer.release})와 매니페스트(${manifest.release}) 버전이 일치하지 않습니다.`)
        }

        // Cache verified metadata for offline inspection
        fs.mkdirSync(this.paths.cacheDir, { recursive: true })
        fs.writeFileSync(this.paths.cachePointerPath, JSON.stringify(pointer, null, 2), 'utf8')
        fs.writeFileSync(this.paths.cacheManifestPath, JSON.stringify(manifest, null, 2), 'utf8')

        return { pointer, manifest }
    }

    /**
     * Fetch news & live server status gracefully (never throws blocking errors if offline).
     */
    async fetchNews(releaseServiceUrl) {
        const base = releaseServiceUrl.replace(/\/+$/, '')
        const opts = { allowInsecureHttp: this.allowInsecureHttp, timeoutMs: 8000 }
        try {
            const { data } = await fetchJson(`${base}/news.json`, opts)
            return data
        } catch {
            const { data } = await fetchJson(`${base}/api/v1/news.json`, opts)
            return data
        }
    }

    async fetchMaintenance(releaseServiceUrl) {
        const base = releaseServiceUrl.replace(/\/+$/, '')
        const { data } = await fetchJson(`${base}/maintenance.json`, {
            allowInsecureHttp: this.allowInsecureHttp,
            timeoutMs: 6000
        })
        return data
    }

    async fetchStatus(releaseServiceUrl) {
        const base = releaseServiceUrl.replace(/\/+$/, '')
        const { data } = await fetchJson(`${base}/api/v1/status.json`, {
            allowInsecureHttp: this.allowInsecureHttp,
            timeoutMs: 8000
        })
        return data
    }

    /**
     * Inspect local instance against a verified manifest and determine exact delta.
     * Detects missing files, hash/size corrupted files, and obsolete unmanaged jars in mods/.
     */
    async computeSyncPlan(manifest) {
        const toDownload = []
        const upToDate = []
        const expectedMods = new Set()

        for (const entry of manifest.files) {
            const safe = validateManifestPath(entry.path, this.paths.instanceDir)
            if (safe.topDir === 'mods') {
                expectedMods.add(path.basename(safe.absolutePath).toLowerCase())
            }

            if (!fs.existsSync(safe.absolutePath)) {
                toDownload.push({ entry, destPath: safe.absolutePath, reason: 'missing' })
                continue
            }

            const stat = fs.statSync(safe.absolutePath)
            if (!stat.isFile() || stat.size !== entry.size) {
                toDownload.push({ entry, destPath: safe.absolutePath, reason: 'size_mismatch' })
                continue
            }

            const { sha256 } = await hashFileSha256(safe.absolutePath)
            if (sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
                toDownload.push({ entry, destPath: safe.absolutePath, reason: 'hash_mismatch' })
                continue
            }

            upToDate.push(entry.path)
        }

        // Detect extra/obsolete mod JARs in mods/ (prevents NeoForge duplicate modId crashes)
        // NEVER touches saves/, screenshots/, options.txt, resourcepacks/, shaderpacks/
        const obsoleteMods = []
        if (fs.existsSync(this.paths.modsDir)) {
            for (const f of fs.readdirSync(this.paths.modsDir, { withFileTypes: true })) {
                if (f.isFile() && f.name.toLowerCase().endsWith('.jar')) {
                    if (!expectedMods.has(f.name.toLowerCase())) {
                        obsoleteMods.push(path.join(this.paths.modsDir, f.name))
                    }
                }
            }
        }

        const totalDownloadBytes = toDownload.reduce((acc, item) => acc + item.entry.size, 0)
        return {
            toDownload,
            upToDate,
            obsoleteMods,
            totalFiles: manifest.files.length,
            totalDownloadBytes,
            isClean: toDownload.length === 0 && obsoleteMods.length === 0
        }
    }

    /**
     * Execute incremental sync or full repair against a verified manifest.
     */
    async syncWithManifest(manifest, onProgress) {
        if (onProgress) {
            onProgress({ stage: 'verify', message: '로컬 파일 무결성 검사 중...', percent: 0 })
        }

        const plan = await this.computeSyncPlan(manifest)
        if (this.logger) {
            this.logger.info(
                'SyncManager',
                `Sync plan for release ${manifest.release}: download=${plan.toDownload.length}, upToDate=${plan.upToDate.length}, removeObsoleteMods=${plan.obsoleteMods.length}`
            )
        }

        // Remove obsolete managed mods first (prevents duplicate modId crashes)
        for (const oldJar of plan.obsoleteMods) {
            try {
                fs.unlinkSync(oldJar)
                if (this.logger) this.logger.info('SyncManager', `Removed obsolete mod: ${path.basename(oldJar)}`)
            } catch (err) {
                throw new Error(`구버전 모드 삭제 실패 (${path.basename(oldJar)}): ${err.message}`)
            }
        }

        let downloadedBytes = 0
        const totalBytes = Math.max(1, plan.totalDownloadBytes)
        const downloadedFiles = []

        for (let i = 0; i < plan.toDownload.length; i++) {
            const item = plan.toDownload[i]
            const fileName = path.basename(item.entry.path)
            if (onProgress) {
                onProgress({
                    stage: 'download',
                    message: `파일 다운로드 중 (${i + 1}/${plan.toDownload.length}): ${fileName}`,
                    currentFile: item.entry.path,
                    completedFiles: i,
                    totalFiles: plan.toDownload.length,
                    percent: Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
                })
            }

            let filePrevBytes = 0
            await downloadVerifiedArtifact(
                item.entry,
                item.destPath,
                this.paths.cacheTmpDir,
                { allowInsecureHttp: this.allowInsecureHttp, maxRetries: 3 },
                (_chunkLen, fileBytes) => {
                    const delta = Math.max(0, fileBytes - filePrevBytes)
                    filePrevBytes = fileBytes
                    downloadedBytes += delta
                    if (onProgress) {
                        onProgress({
                            stage: 'download',
                            message: `파일 다운로드 중 (${i + 1}/${plan.toDownload.length}): ${fileName}`,
                            currentFile: item.entry.path,
                            completedFiles: i,
                            totalFiles: plan.toDownload.length,
                            percent: Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
                        })
                    }
                }
            )
            downloadedFiles.push(item.entry.path)
        }

        // Final post-sync verification pass
        const finalCheck = await this.computeSyncPlan(manifest)
        if (!finalCheck.isClean) {
            throw new Error(`동기화 후 검증 실패: ${finalCheck.toDownload.length}개 파일 불일치`)
        }

        // Auto-enable bundled client resource packs in options.txt so they load at game startup
        // instead of downloading/reloading on every server join.
        const managedResourcePacks = (manifest.files || [])
            .filter((f) => {
                const normalized = String(f.path || '').replace(/\\/g, '/')
                return normalized.startsWith('resourcepacks/')
                    && normalized.toLowerCase().endsWith('.zip')
                    && f.autoEnable !== false
            })
            .map((f) => path.basename(f.path))

        if (managedResourcePacks.length > 0 && this.paths.optionsTxtPath) {
            const rpRes = ensureResourcePacksEnabled(this.paths.optionsTxtPath, managedResourcePacks)
            if (rpRes.changed && this.logger) {
                this.logger.info('SyncManager', `Enabled bundled resource packs in options.txt: ${rpRes.enabled.join(', ')}`)
            }
        }

        if (onProgress) {
            onProgress({ stage: 'done', message: '모드팩 동기화 및 검증 완료', percent: 100 })
        }

        return {
            release: manifest.release,
            downloadedCount: downloadedFiles.length,
            downloadedFiles,
            removedObsoleteCount: plan.obsoleteMods.length,
            enabledResourcePacks: managedResourcePacks,
            totalFiles: manifest.files.length
        }
    }

    /**
     * Reset managed instance directories while preserving player saves/ and screenshots/ by default (PDF p.7).
     */
    resetInstance({ preserveSaves = true } = {}) {
        const managedDirs = ['mods', 'config', 'versions', 'libraries']
        for (const sub of managedDirs) {
            const target = path.join(this.paths.instanceDir, sub)
            if (fs.existsSync(target)) {
                fs.rmSync(target, { recursive: true, force: true })
            }
            fs.mkdirSync(target, { recursive: true })
        }
        if (!preserveSaves && fs.existsSync(this.paths.savesDir)) {
            fs.rmSync(this.paths.savesDir, { recursive: true, force: true })
            fs.mkdirSync(this.paths.savesDir, { recursive: true })
        }
        if (this.logger) {
            this.logger.info('SyncManager', `Instance reset completed (preserveSaves=${preserveSaves}).`)
        }
    }
}

module.exports = {
    SyncManager,
    fetchJson,
    downloadToTempFile,
    downloadVerifiedArtifact
}
