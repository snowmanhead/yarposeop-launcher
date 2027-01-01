'use strict'

const { spawn } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const https = require('https')
const path = require('path')
const AdmZip = require('adm-zip')
const { hashFileSha1, hashFileSha256 } = require('./core/crypto')
const { APP_NAME, SERVER_NAME, SERVER_HOST, SERVER_PORT } = require('./constants')

const MOJANG_MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'
const MOJANG_RESOURCES_BASE = 'https://resources.download.minecraft.net'
const NEOFORGE_MAVEN_BASE = 'https://maven.neoforged.net/releases/net/neoforged/neoforge'

function httpGetBuffer(urlStr, redirects = 0) {
    return new Promise((resolve, reject) => {
        if (redirects > 6) return reject(new Error(`Too many redirects: ${urlStr}`))
        const parsed = new URL(urlStr)
        const client = parsed.protocol === 'https:' ? https : http
        const req = client.get(parsed, { headers: { 'User-Agent': 'YarposeopLauncher/1.0' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume()
                return resolve(httpGetBuffer(new URL(res.headers.location, parsed).toString(), redirects + 1))
            }
            const chunks = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    return reject(new Error(`HTTP ${res.statusCode} for ${urlStr}`))
                }
                resolve(Buffer.concat(chunks))
            })
        })
        req.on('error', reject)
        req.setTimeout(30000, () => req.destroy(new Error(`Timeout fetching ${urlStr}`)))
    })
}

async function downloadFileChecked(urlStr, destPath, expected = {}, cacheTmpDir) {
    if (fs.existsSync(destPath)) {
        if (expected.sha1) {
            const { sha1 } = await hashFileSha1(destPath)
            if (sha1.toLowerCase() === expected.sha1.toLowerCase()) return false
        } else if (expected.sha256) {
            const { sha256 } = await hashFileSha256(destPath)
            if (sha256.toLowerCase() === expected.sha256.toLowerCase()) return false
        } else if (expected.size && fs.statSync(destPath).size === expected.size) {
            return false
        }
    }

    const tmpPath = path.join(cacheTmpDir, `nf-${Date.now()}-${crypto.randomBytes(5).toString('hex')}.tmp`)
    fs.mkdirSync(path.dirname(tmpPath), { recursive: true })
    let lastErr
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const buf = await httpGetBuffer(urlStr)
            fs.writeFileSync(tmpPath, buf)
            if (expected.sha1) {
                const { sha1 } = await hashFileSha1(tmpPath)
                if (sha1.toLowerCase() !== expected.sha1.toLowerCase()) {
                    throw new Error(`SHA-1 mismatch for ${path.basename(destPath)}`)
                }
            }
            if (expected.sha256) {
                const { sha256 } = await hashFileSha256(tmpPath)
                if (sha256.toLowerCase() !== expected.sha256.toLowerCase()) {
                    throw new Error(`SHA-256 mismatch for ${path.basename(destPath)}`)
                }
            }
            fs.mkdirSync(path.dirname(destPath), { recursive: true })
            fs.renameSync(tmpPath, destPath)
            return true
        } catch (err) {
            lastErr = err
            try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch {}
        }
    }
    throw lastErr
}

function getMojangOsName() {
    if (process.platform === 'win32') return 'windows'
    if (process.platform === 'darwin') return 'osx'
    return 'linux'
}

/**
 * Evaluate Mojang version JSON rules (OS name/arch and optional feature flags).
 */
function evaluateRules(rules, features = {}) {
    if (!Array.isArray(rules) || rules.length === 0) return true
    const currentOs = getMojangOsName()
    const currentArch = process.arch === 'x64' ? 'x86_64' : process.arch
    let allowed = false

    for (const rule of rules) {
        let match = true
        if (rule.os) {
            if (rule.os.name && rule.os.name !== currentOs) match = false
            if (rule.os.arch) {
                const archWant = rule.os.arch
                if (archWant === 'x86' && process.arch !== 'ia32') match = false
                if (archWant === 'x86_64' && currentArch !== 'x86_64') match = false
                if (archWant === 'arm64' && process.arch !== 'arm64') match = false
            }
        }
        if (rule.features) {
            for (const [k, v] of Object.entries(rule.features)) {
                if (Boolean(features[k]) !== Boolean(v)) {
                    match = false
                }
            }
        }
        if (match) {
            allowed = rule.action === 'allow'
        }
    }
    return allowed
}

function shouldSkipNonMatchingNativeArtifact(libName) {
    if (!libName) return false
    const lower = libName.toLowerCase()
    if (process.platform === 'win32' && process.arch === 'x64') {
        if (lower.endsWith(':natives-windows-arm64') || lower.endsWith(':natives-windows-x86')) {
            return true
        }
    }
    return false
}

function mavenCoordinateToRelPath(coord) {
    const parts = coord.split(':')
    const group = parts[0].replace(/\./g, '/')
    const artifact = parts[1]
    const version = parts[2]
    const classifier = parts[3] ? `-${parts[3]}` : ''
    return `${group}/${artifact}/${version}/${artifact}-${version}${classifier}.jar`
}

function libraryDedupKey(coord) {
    const parts = coord.split(':')
    return `${parts[0]}:${parts[1]}:${parts[3] || ''}`
}

/**
 * Seed default options.txt on first install/launch so Minecraft starts in Korean (ko_kr).
 * Never overwrites an existing options.txt so player preferences are always preserved.
 */
function ensureDefaultOptionsTxt(optionsTxtPath) {
    if (fs.existsSync(optionsTxtPath)) return false
    fs.mkdirSync(path.dirname(optionsTxtPath), { recursive: true })
    fs.writeFileSync(optionsTxtPath, 'lang:ko_kr\n', 'utf8')
    return true
}

/**
 * Ensure bundled client resource packs (e.g. Fancy-GUI-Overhaul-Dark.zip) are enabled in options.txt
 * while preserving every other player setting (lang, fov, keybinds, audio, custom resource packs, etc.).
 *
 * When `onlyIfEmpty` is true, updates options.txt only if it does not exist yet or currently has an
 * empty/missing `resourcePacks` list (useful on launch for players upgrading from an older launcher).
 */
function ensureResourcePacksEnabled(optionsTxtPath, packFileNames = [], options = {}) {
    const { onlyIfEmpty = false } = options
    const packIds = []
    const seen = new Set()
    for (const raw of packFileNames || []) {
        const cleaned = String(raw || '').trim().replace(/^file\//i, '')
        const base = path.basename(cleaned)
        if (!base) continue
        const id = `file/${base}`
        if (!seen.has(id.toLowerCase())) {
            seen.add(id.toLowerCase())
            packIds.push(id)
        }
    }
    if (packIds.length === 0) {
        return { changed: false, enabled: [] }
    }

    if (!fs.existsSync(optionsTxtPath)) {
        fs.mkdirSync(path.dirname(optionsTxtPath), { recursive: true })
        const list = ['vanilla', 'mod_resources', ...packIds]
        const content = `lang:ko_kr\nresourcePacks:${JSON.stringify(list)}\n`
        fs.writeFileSync(optionsTxtPath, content, 'utf8')
        return { changed: true, enabled: packIds }
    }

    const rawText = fs.readFileSync(optionsTxtPath, 'utf8')
    const eol = rawText.includes('\r\n') ? '\r\n' : '\n'
    const hadTrailingNewline = rawText.endsWith('\n')
    const lines = rawText.split(/\r?\n/)
    if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop()
    }

    let rpIdx = -1
    let currentPacks = []
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('resourcePacks:')) {
            rpIdx = i
            const val = lines[i].slice('resourcePacks:'.length).trim()
            try {
                const parsed = JSON.parse(val)
                if (Array.isArray(parsed)) {
                    currentPacks = parsed.filter((x) => typeof x === 'string')
                }
            } catch {
                currentPacks = []
            }
            break
        }
    }

    if (onlyIfEmpty && currentPacks.length > 0) {
        return { changed: false, enabled: [] }
    }

    const nextPacks = currentPacks.length > 0 ? [...currentPacks] : ['vanilla', 'mod_resources']
    const existingLower = new Set(nextPacks.map((p) => p.toLowerCase()))
    const added = []
    for (const id of packIds) {
        if (!existingLower.has(id.toLowerCase())) {
            nextPacks.push(id)
            existingLower.add(id.toLowerCase())
            added.push(id)
        }
    }

    // Also remove managed packs from incompatibleResourcePacks if previously marked incompatible
    let incompChanged = false
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('incompatibleResourcePacks:')) {
            const val = lines[i].slice('incompatibleResourcePacks:'.length).trim()
            try {
                const parsed = JSON.parse(val)
                if (Array.isArray(parsed)) {
                    const filtered = parsed.filter((x) => typeof x === 'string' && !seen.has(x.toLowerCase()))
                    if (filtered.length !== parsed.length) {
                        lines[i] = `incompatibleResourcePacks:${JSON.stringify(filtered)}`
                        incompChanged = true
                    }
                }
            } catch {}
            break
        }
    }

    if (added.length === 0 && !incompChanged) {
        return { changed: false, enabled: [] }
    }

    const nextLine = `resourcePacks:${JSON.stringify(nextPacks)}`
    if (rpIdx >= 0) {
        lines[rpIdx] = nextLine
    } else {
        lines.push(nextLine)
    }

    const outText = lines.join(eol) + eol
    const tmpPath = `${optionsTxtPath}.tmp.${Date.now()}`
    fs.writeFileSync(tmpPath, outText, 'utf8')
    fs.renameSync(tmpPath, optionsTxtPath)
    return { changed: true, enabled: added }
}

/**
 * Write a minimal valid uncompressed Minecraft NBT servers.dat with the configured 야르포섭 entry
 * so the player sees the server immediately on first launch (PDF p.3 Normal Launch step 05).
 */
function ensureServersDat(serversDatPath, serverName = SERVER_NAME, serverHost = SERVER_HOST, serverPort = SERVER_PORT) {
    if (fs.existsSync(serversDatPath)) return false

    const address = serverPort && Number(serverPort) !== 25565 ? `${serverHost}:${serverPort}` : serverHost
    const parts = []
    const pushByte = (b) => parts.push(Buffer.from([b]))
    const pushShort = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n, 0); parts.push(b) }
    const pushInt = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n, 0); parts.push(b) }
    const pushUtf8 = (s) => {
        const buf = Buffer.from(String(s), 'utf8')
        pushShort(buf.length)
        parts.push(buf)
    }
    const pushTagString = (name, val) => {
        pushByte(8) // TAG_String
        pushUtf8(name)
        pushUtf8(val)
    }

    // Root TAG_Compound ""
    pushByte(10)
    pushUtf8('')
    // TAG_List "servers" of TAG_Compound (type 10), length 1
    pushByte(9)
    pushUtf8('servers')
    pushByte(10)
    pushInt(1)
    // Entry 0 fields
    pushTagString('ip', address)
    pushTagString('name', serverName)
    pushByte(1) // TAG_Byte "acceptTextures" = 1
    pushUtf8('acceptTextures')
    pushByte(1)
    pushByte(0) // End entry compound
    pushByte(0) // End root compound

    fs.mkdirSync(path.dirname(serversDatPath), { recursive: true })
    fs.writeFileSync(serversDatPath, Buffer.concat(parts))
    return true
}

async function runPool(items, concurrency, worker) {
    let idx = 0
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (idx < items.length) {
            const current = items[idx++]
            await worker(current, idx)
        }
    })
    await Promise.all(runners)
}

/**
 * Dedicated NeoForge Adapter (PDF Section 05 - Compatibility Gate).
 * Orchestrates official NeoForge client installation into the isolated Yarposeop instance,
 * reconciles Mojang vanilla + NeoForge libraries/assets, and builds launch arguments from
 * official generated metadata.
 */
class NeoForgeAdapter {
    constructor({ paths, logger }) {
        this.paths = paths
        this.logger = logger
        this.activeProcess = null
    }

    getNeoForgeVersionId(neoforgeVersion) {
        return `neoforge-${neoforgeVersion}`
    }

    getNeoForgeJsonPath(neoforgeVersion) {
        const id = this.getNeoForgeVersionId(neoforgeVersion)
        return path.join(this.paths.versionsDir, id, `${id}.json`)
    }

    getVanillaJsonPath(mcVersion) {
        return path.join(this.paths.versionsDir, mcVersion, `${mcVersion}.json`)
    }

    isRuntimeInstalled(mcVersion, neoforgeVersion) {
        const nfJson = this.getNeoForgeJsonPath(neoforgeVersion)
        const mcJson = this.getVanillaJsonPath(mcVersion)
        const mcJar = path.join(this.paths.versionsDir, mcVersion, `${mcVersion}.jar`)
        const nfMarker = path.join(this.paths.librariesDir, 'net', 'neoforged', 'neoforge', neoforgeVersion)
        return fs.existsSync(nfJson) && fs.existsSync(mcJson) && fs.existsSync(mcJar) && fs.existsSync(nfMarker)
    }

    /**
     * Step 1: Fetch & save pinned Mojang vanilla version JSON and client JAR.
     */
    async ensureVanillaVersion(mcVersion, onProgress) {
        const mcJsonPath = this.getVanillaJsonPath(mcVersion)
        let mcMeta

        if (!fs.existsSync(mcJsonPath)) {
            if (onProgress) onProgress({ stage: 'vanilla', message: `Minecraft ${mcVersion} 메타데이터 조회 중...`, percent: 5 })
            const manifestBuf = await httpGetBuffer(MOJANG_MANIFEST_URL)
            const manifest = JSON.parse(manifestBuf.toString('utf8'))
            const found = manifest.versions.find((v) => v.id === mcVersion)
            if (!found) {
                throw new Error(`Mojang 버전 매니페스트에서 Minecraft '${mcVersion}'을(를) 찾을 수 없습니다.`)
            }
            const verBuf = await httpGetBuffer(found.url)
            mcMeta = JSON.parse(verBuf.toString('utf8'))
            fs.mkdirSync(path.dirname(mcJsonPath), { recursive: true })
            fs.writeFileSync(mcJsonPath, JSON.stringify(mcMeta, null, 2), 'utf8')
        } else {
            mcMeta = JSON.parse(fs.readFileSync(mcJsonPath, 'utf8'))
        }

        const clientInfo = mcMeta.downloads?.client
        if (!clientInfo?.url) {
            throw new Error(`Minecraft ${mcVersion} 클라이언트 다운로드 정보가 없습니다.`)
        }
        const mcJarPath = path.join(this.paths.versionsDir, mcVersion, `${mcVersion}.jar`)
        if (onProgress) onProgress({ stage: 'vanilla', message: `Minecraft ${mcVersion} 클라이언트 검증 중...`, percent: 12 })
        await downloadFileChecked(clientInfo.url, mcJarPath, { sha1: clientInfo.sha1 }, this.paths.cacheTmpDir)

        return mcMeta
    }

    /**
     * Step 2: Download official NeoForge installer JAR (with Maven SHA-256 check)
     * and invoke `--installClient` into the isolated instance directory.
     */
    async ensureNeoForgeInstalled(mcVersion, neoforgeVersion, javaCliPath, onProgress, forceReinstall = false) {
        const nfJsonPath = this.getNeoForgeJsonPath(neoforgeVersion)
        const nfLibDir = path.join(this.paths.librariesDir, 'net', 'neoforged', 'neoforge', neoforgeVersion)

        if (!forceReinstall && fs.existsSync(nfJsonPath) && fs.existsSync(nfLibDir)) {
            if (this.logger) this.logger.info('NeoForgeAdapter', `NeoForge ${neoforgeVersion} metadata already present.`)
            return JSON.parse(fs.readFileSync(nfJsonPath, 'utf8'))
        }

        const installerFileName = `neoforge-${neoforgeVersion}-installer.jar`
        const installerUrl = `${NEOFORGE_MAVEN_BASE}/${neoforgeVersion}/${installerFileName}`
        const installerShaUrl = `${installerUrl}.sha256`
        const installerPath = path.join(this.paths.cacheInstallersDir, installerFileName)

        if (onProgress) {
            onProgress({ stage: 'neoforge', message: `공식 NeoForge ${neoforgeVersion} 인스톨러 다운로드 중...`, percent: 20 })
        }

        let expectedSha256 = null
        try {
            const shaBuf = await httpGetBuffer(installerShaUrl)
            const trimmed = shaBuf.toString('utf8').trim().split(/\s+/)[0]
            if (/^[a-f0-9]{64}$/i.test(trimmed)) expectedSha256 = trimmed
        } catch {
            if (this.logger) this.logger.warn('NeoForgeAdapter', 'Could not fetch optional .sha256 sidecar for NeoForge installer.')
        }

        await downloadFileChecked(installerUrl, installerPath, { sha256: expectedSha256 }, this.paths.cacheTmpDir)

        // Official NeoForge client installer requires launcher_profiles.json in the target directory
        const profilesPath = path.join(this.paths.instanceDir, 'launcher_profiles.json')
        if (!fs.existsSync(profilesPath)) {
            fs.writeFileSync(profilesPath, JSON.stringify({ profiles: {}, settings: {}, version: 3 }, null, 2), 'utf8')
        }

        if (onProgress) {
            onProgress({
                stage: 'neoforge',
                message: `공식 NeoForge ${neoforgeVersion} 런타임 설치 중 (격리 인스턴스)...`,
                percent: 32
            })
        }
        if (this.logger) {
            this.logger.info('NeoForgeAdapter', `Running official NeoForge installer into ${this.paths.instanceDir}`)
        }

        await new Promise((resolve, reject) => {
            const child = spawn(
                javaCliPath,
                ['-jar', installerPath, '--installClient', this.paths.instanceDir],
                { cwd: this.paths.instanceDir, windowsHide: true }
            )
            let tailOutput = ''
            const handleChunk = (chunk) => {
                const text = chunk.toString('utf8')
                tailOutput = (tailOutput + text).slice(-4000)
                const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
                const lastLine = lines[lines.length - 1]
                if (lastLine && onProgress) {
                    onProgress({
                        stage: 'neoforge',
                        message: `NeoForge 설치: ${lastLine.slice(0, 72)}`,
                        percent: 42
                    })
                }
            }
            child.stdout.on('data', handleChunk)
            child.stderr.on('data', handleChunk)
            child.on('error', reject)
            child.on('close', (code) => {
                if (code === 0) {
                    resolve()
                } else {
                    reject(new Error(`NeoForge 인스톨러 실행 실패 (exit code ${code}): ${tailOutput.slice(-600)}`))
                }
            })
        })

        if (!fs.existsSync(nfJsonPath)) {
            throw new Error(`NeoForge 인스톨러 완료 후 메타데이터(${nfJsonPath})가 생성되지 않았습니다.`)
        }

        if (this.logger) {
            this.logger.info('NeoForgeAdapter', `Official NeoForge ${neoforgeVersion} installation succeeded.`)
        }
        return JSON.parse(fs.readFileSync(nfJsonPath, 'utf8'))
    }

    /**
     * Step 3: Reconcile all Vanilla + NeoForge libraries and Mojang assets into isolated instance.
     */
    async ensureLibrariesAndAssets(mcMeta, nfMeta, onProgress, options = {}) {
        const allLibs = [...(nfMeta.libraries || []), ...(mcMeta.libraries || [])]
        const libTasks = []
        const seenRel = new Set()

        for (const lib of allLibs) {
            if (!evaluateRules(lib.rules)) continue
            if (shouldSkipNonMatchingNativeArtifact(lib.name)) continue

            const artifact = lib.downloads?.artifact
            if (artifact && artifact.url) {
                const rel = artifact.path || mavenCoordinateToRelPath(lib.name)
                if (!seenRel.has(rel)) {
                    seenRel.add(rel)
                    libTasks.push({
                        url: artifact.url,
                        dest: path.join(this.paths.librariesDir, ...rel.split('/')),
                        sha1: artifact.sha1
                    })
                }
            }
        }

        let completedLibs = 0
        await runPool(libTasks, 6, async (task) => {
            await downloadFileChecked(task.url, task.dest, { sha1: task.sha1 }, this.paths.cacheTmpDir)
            completedLibs++
            if (onProgress && (completedLibs % 5 === 0 || completedLibs === libTasks.length)) {
                const pct = 50 + Math.round((completedLibs / Math.max(1, libTasks.length)) * 20)
                onProgress({
                    stage: 'libraries',
                    message: `라이브러리 확인 중 (${completedLibs}/${libTasks.length})`,
                    percent: pct
                })
            }
        })

        // Skip downloading 450MB of game audio/lang assets only in explicitly requested fast unit test mode
        if (options.skipAssets) {
            return
        }

        const assetIndexInfo = mcMeta.assetIndex
        if (assetIndexInfo?.url) {
            const indexPath = path.join(this.paths.assetsDir, 'indexes', `${assetIndexInfo.id}.json`)
            await downloadFileChecked(assetIndexInfo.url, indexPath, { sha1: assetIndexInfo.sha1 }, this.paths.cacheTmpDir)
            const assetIndex = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
            const objects = Object.values(assetIndex.objects || {})
            const uniqueAssets = new Map()
            for (const obj of objects) {
                if (obj.hash && !uniqueAssets.has(obj.hash)) {
                    uniqueAssets.set(obj.hash, obj)
                }
            }
            const missingAssets = []
            for (const [hash, obj] of uniqueAssets.entries()) {
                const prefix = hash.slice(0, 2)
                const dest = path.join(this.paths.assetsDir, 'objects', prefix, hash)
                if (!fs.existsSync(dest) || fs.statSync(dest).size !== obj.size) {
                    missingAssets.push({
                        url: `${MOJANG_RESOURCES_BASE}/${prefix}/${hash}`,
                        dest,
                        sha1: hash
                    })
                }
            }
            if (missingAssets.length > 0) {
                let doneAssets = 0
                await runPool(missingAssets, 10, async (task) => {
                    await downloadFileChecked(task.url, task.dest, { sha1: task.sha1 }, this.paths.cacheTmpDir)
                    doneAssets++
                    if (onProgress && (doneAssets % 25 === 0 || doneAssets === missingAssets.length)) {
                        const pct = 70 + Math.round((doneAssets / missingAssets.length) * 25)
                        onProgress({
                            stage: 'assets',
                            message: `게임 리소스 다운로드 중 (${doneAssets}/${missingAssets.length})`,
                            percent: pct
                        })
                    }
                })
            }
        }
    }

    /**
     * Full runtime installation/validation orchestration.
     */
    async prepareRuntime({ mcVersion, neoforgeVersion, javaCliPath, forceReinstall = false, skipAssets = false, server }, onProgress) {
        const mcMeta = await this.ensureVanillaVersion(mcVersion, onProgress)
        const nfMeta = await this.ensureNeoForgeInstalled(mcVersion, neoforgeVersion, javaCliPath, onProgress, forceReinstall)
        await this.ensureLibrariesAndAssets(mcMeta, nfMeta, onProgress, { skipAssets })
        ensureServersDat(
            this.paths.serversDatPath,
            server?.name || SERVER_NAME,
            server?.host || SERVER_HOST,
            server?.port || SERVER_PORT
        )
        ensureDefaultOptionsTxt(this.paths.optionsTxtPath)
        if (onProgress) onProgress({ stage: 'runtime_ready', message: `NeoForge ${neoforgeVersion} 런타임 준비 완료`, percent: 100 })
        return { mcMeta, nfMeta }
    }

    /**
     * Build complete JVM + Game launch arguments directly from official generated NeoForge + Vanilla JSONs.
     */
    buildLaunchSpec({ mcVersion, neoforgeVersion, account, memory, windowConfig, launcherVersion = '1.0.0' }) {
        const mcMeta = JSON.parse(fs.readFileSync(this.getVanillaJsonPath(mcVersion), 'utf8'))
        const nfMeta = JSON.parse(fs.readFileSync(this.getNeoForgeJsonPath(neoforgeVersion), 'utf8'))
        const versionId = this.getNeoForgeVersionId(neoforgeVersion)
        const nativesDir = path.join(this.paths.versionsDir, versionId, 'natives')
        fs.mkdirSync(nativesDir, { recursive: true })

        // Build deduplicated classpath: NeoForge libraries take priority over Vanilla libraries
        const cpMap = new Map()
        const addLibList = (libs) => {
            for (const lib of libs || []) {
                if (!evaluateRules(lib.rules)) continue
                if (shouldSkipNonMatchingNativeArtifact(lib.name)) continue
                const rel = lib.downloads?.artifact?.path || mavenCoordinateToRelPath(lib.name)
                const fullPath = path.join(this.paths.librariesDir, ...rel.split('/'))
                const key = libraryDedupKey(lib.name)
                if (!cpMap.has(key) && fs.existsSync(fullPath)) {
                    cpMap.set(key, fullPath)
                }
            }
        }
        addLibList(nfMeta.libraries)
        addLibList(mcMeta.libraries)

        const classpath = Array.from(cpMap.values()).join(path.delimiter)

        const vars = {
            auth_player_name: account.displayName,
            version_name: versionId,
            game_directory: this.paths.instanceDir,
            assets_root: this.paths.assetsDir,
            assets_index_name: mcMeta.assetIndex?.id || mcMeta.assets || mcVersion,
            auth_uuid: String(account.uuid || '').replace(/-/g, ''),
            auth_access_token: account.accessToken,
            clientid: '',
            auth_xuid: account.xuid || '',
            user_type: 'msa',
            version_type: `${APP_NAME} ${launcherVersion}`,
            natives_directory: nativesDir,
            launcher_name: 'YarposeopLauncher',
            launcher_version: launcherVersion,
            classpath,
            library_directory: this.paths.librariesDir,
            classpath_separator: path.delimiter,
            resolution_width: String(windowConfig?.width || 1280),
            resolution_height: String(windowConfig?.height || 720)
        }

        const features = {
            is_demo_user: false,
            has_custom_resolution: Boolean(windowConfig && !windowConfig.fullscreen && windowConfig.width && windowConfig.height)
        }

        const substitute = (str) => String(str).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, k) => (vars[k] !== undefined ? vars[k] : ''))

        const expandArgArray = (arr) => {
            const out = []
            for (const item of arr || []) {
                if (typeof item === 'string') {
                    out.push(substitute(item))
                } else if (item && typeof item === 'object' && evaluateRules(item.rules, features)) {
                    const vals = Array.isArray(item.value) ? item.value : [item.value]
                    for (const v of vals) out.push(substitute(v))
                }
            }
            return out
        }

        const minMB = memory?.minMB || 4096
        const maxMB = memory?.maxMB || 6144

        const jvmArgs = [
            `-Xms${minMB}M`,
            `-Xmx${maxMB}M`,
            '-XX:+UnlockExperimentalVMOptions',
            '-XX:+UseG1GC',
            '-XX:G1NewSizePercent=20',
            '-XX:G1ReservePercent=20',
            '-XX:MaxGCPauseMillis=50',
            '-XX:G1HeapRegionSize=32M',
            ...expandArgArray(mcMeta.arguments?.jvm),
            ...expandArgArray(nfMeta.arguments?.jvm)
        ]

        const gameArgs = [
            ...expandArgArray(mcMeta.arguments?.game),
            ...expandArgArray(nfMeta.arguments?.game)
        ]

        if (windowConfig?.fullscreen) {
            gameArgs.push('--fullscreen')
        }

        return {
            mainClass: nfMeta.mainClass,
            cwd: this.paths.instanceDir,
            args: [...jvmArgs, nfMeta.mainClass, ...gameArgs],
            versionId,
            classpathCount: cpMap.size
        }
    }

    /**
     * Spawn the modded Minecraft NeoForge client process and monitor its lifecycle.
     */
    launchGame({ javaExecPath, mcVersion, neoforgeVersion, account, memory, windowConfig, launcherVersion, onExit, onLog }) {
        if (this.activeProcess) {
            throw new Error('마인크래프트가 이미 실행 중입니다.')
        }

        ensureDefaultOptionsTxt(this.paths.optionsTxtPath)
        ensureServersDat(this.paths.serversDatPath)

        const spec = this.buildLaunchSpec({
            mcVersion,
            neoforgeVersion,
            account,
            memory,
            windowConfig,
            launcherVersion
        })

        if (this.logger) {
            this.logger.info(
                'NeoForgeAdapter',
                `Launching ${spec.versionId} (mainClass=${spec.mainClass}, cpEntries=${spec.classpathCount}, cwd=${spec.cwd})`
            )
        }

        const child = spawn(javaExecPath, spec.args, {
            cwd: spec.cwd,
            windowsHide: false
        })
        this.activeProcess = child

        let stderrTail = ''
        child.stdout.on('data', (chunk) => {
            const text = chunk.toString('utf8')
            if (onLog) onLog('stdout', text)
        })
        child.stderr.on('data', (chunk) => {
            const text = chunk.toString('utf8')
            stderrTail = (stderrTail + text).slice(-4000)
            if (onLog) onLog('stderr', text)
        })

        child.on('error', (err) => {
            this.activeProcess = null
            if (this.logger) this.logger.error('NeoForgeAdapter', 'Minecraft process failed to start', err)
            if (onExit) {
                onExit({
                    code: -1,
                    crashed: true,
                    summary: `게임 프로세스 시작 실패: ${err.message}`,
                    logPath: path.join(this.paths.gameLogsDir, 'latest.log')
                })
            }
        })

        child.on('close', (code, signal) => {
            this.activeProcess = null
            const crashed = code !== 0 && code !== null
            if (this.logger) {
                this.logger.info('NeoForgeAdapter', `Minecraft exited with code=${code} signal=${signal || 'none'}`)
            }
            if (onExit) {
                onExit({
                    code,
                    signal,
                    crashed,
                    summary: crashed
                        ? `게임이 비정상 종료되었습니다 (종료 코드: ${code}). 지원 탭에서 로그 열기 또는 진단 번들 내보내기를 확인해 주세요.`
                        : '게임이 정상 종료되었습니다.',
                    stderrTail: crashed ? stderrTail : '',
                    logPath: path.join(this.paths.gameLogsDir, 'latest.log')
                })
            }
        })

        return { pid: child.pid, versionId: spec.versionId }
    }
}

module.exports = {
    NeoForgeAdapter,
    ensureDefaultOptionsTxt,
    ensureResourcePacksEnabled,
    ensureServersDat,
    evaluateRules,
    mavenCoordinateToRelPath
}
