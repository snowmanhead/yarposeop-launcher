#!/usr/bin/env node
'use strict'

/**
 * GitHub-Native Release Publisher for Yarposeop Launcher ($0 GCP cost).
 *
 * Strategy:
 * - Large mod JARs (including 322MB Cobblemon JAR, which exceeds Git's 100MB limit)
 *   are uploaded as GitHub Release assets (up to 2GB per file, free unlimited HTTPS CDN).
 * - Small client configs (<100KB total) + signed manifest.json + signed stable.json + news.json
 *   + maintenance.json are stored under distribution/ in the GitHub repo and served over HTTPS
 *   via raw.githubusercontent.com.
 */
const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const { hashFileSha256, signDocument } = require('../shared/crypto')
const { validateManifestPath } = require('../shared/path-safety')
const { validateManifestSchema, validateChannelPointer } = require('../shared/schema')
const { ensureKeys } = require('./generate-keys')

const ROOT = path.resolve(__dirname, '..')
const SERVICE_CONFIG_PATH = path.join(ROOT, 'release-service', 'config.json')
const DIST_DIR = path.join(ROOT, 'distribution')

const SERVER_ONLY_MOD_PATTERNS = [
    /^lithium-/i,
    /^spark-.*server/i,
    /^chunky-/i,
    /^bluemap-/i,
    /^luckperms-/i
]

const SERVER_ONLY_CONFIG_PATTERNS = [
    /-server\.toml$/i,
    /^lithium\.properties$/i,
    /^fml\.toml$/i,
    /secret/i,
    /token/i,
    /credential/i,
    /password/i
]

const CLIENT_OPT_MOD_PATTERNS = [
    /^sodium-/i,
    /^entityculling-/i,
    /^ferritecore-/i,
    /^immediatelyfast-/i,
    /^iris-/i
]

function parseArgs(argv) {
    const args = {}
    for (let i = 2; i < argv.length; i++) {
        const arg = argv[i]
        if (arg.startsWith('--')) {
            const key = arg.slice(2)
            const next = argv[i + 1]
            if (!next || next.startsWith('--')) {
                args[key] = true
            } else {
                args[key] = next
                i++
            }
        }
    }
    return args
}

function sanitizeModFileName(name) {
    return name.replace(/\s+\.jar$/i, '.jar').trim()
}

/**
 * GitHub Release asset names replace spaces and certain characters; keep URL-safe asset names
 * while preserving the exact clean destination filename in manifest `path`.
 */
function toGitHubAssetName(fileName) {
    return fileName.replace(/[^a-zA-Z0-9._+-]/g, '_')
}

function walkFiles(baseDir, currentDir = baseDir) {
    const results = []
    if (!fs.existsSync(currentDir)) return results
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const full = path.join(currentDir, entry.name)
        if (entry.isDirectory()) {
            results.push(...walkFiles(baseDir, full))
        } else if (entry.isFile()) {
            results.push({
                fullPath: full,
                relPath: path.relative(baseDir, full).replace(/\\/g, '/')
            })
        }
    }
    return results
}

function encodeUrlPath(relPath) {
    return relPath.split('/').map(encodeURIComponent).join('/')
}

function runCmd(bin, args, opts = {}) {
    console.log(`> ${bin} ${args.join(' ')}`)
    return execFileSync(bin, args, { stdio: 'inherit', ...opts })
}

async function buildAndPublishGitHubRelease(opts = {}) {
    const repo = opts.repo // e.g., "username/yarposeop-modpack"
    if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
        throw new Error('Missing valid --repo <owner>/<repo> (e.g., --repo chae/yarposeop-modpack)')
    }
    const branch = opts.branch || 'main'
    const channel = opts.channel || 'stable'
    const releaseId = opts.release || '1.0.0'
    const tag = opts.tag || (channel === 'stable' ? `modpack-v${releaseId}` : `modpack-${channel}-v${releaseId}`)
    const upload = opts.upload !== false
    const serviceConfig = JSON.parse(fs.readFileSync(SERVICE_CONFIG_PATH, 'utf8'))
    const minecraft = opts.minecraft || serviceConfig.defaults.minecraft || '1.21.11'
    const neoforge = opts.neoforge || serviceConfig.defaults.neoforge || '21.11.48'
    const javaMajor = Number(opts.java || serviceConfig.defaults.java || 21)
    const serverHost = opts.serverHost || (channel === 'debug' ? 'localhost' : (serviceConfig.minecraftServer?.host || 'yar.mcv.kr'))
    const serverPort = Number(opts.serverPort || serviceConfig.minecraftServer?.port || 25565)
    const serverName = channel === 'debug' ? '야르포섭 [디버그]' : (serviceConfig.minecraftServer?.name || '야르포섭')
    const modsSourceDir = path.resolve(opts.modsDir || serviceConfig.sourcePaths.clientModpackDir)
    const configsSourceDir = path.resolve(opts.configsDir || serviceConfig.sourcePaths.serverConfigDir)
    const resourcePacksSourceDir = opts.resourcePacksDir
        ? path.resolve(opts.resourcePacksDir)
        : (serviceConfig.sourcePaths.resourcePacksDir
            ? path.resolve(ROOT, 'release-service', serviceConfig.sourcePaths.resourcePacksDir)
            : null)

    const rawBaseUrl = `https://raw.githubusercontent.com/${repo}/${branch}/distribution`
    const releaseDownloadBase = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`

    const { privateKey } = ensureKeys(false)

    // Prepare distribution/ directory (committed to GitHub repo — NO large JARs inside git!)
    const releaseDistDir = path.join(DIST_DIR, 'releases', releaseId)
    const configOutDir = path.join(releaseDistDir, 'files', 'config')
    const stagingAssetsDir = path.join(ROOT, 'release-service', 'storage', 'github-assets', releaseId)

    fs.rmSync(releaseDistDir, { recursive: true, force: true })
    fs.rmSync(stagingAssetsDir, { recursive: true, force: true })
    fs.mkdirSync(configOutDir, { recursive: true })
    fs.mkdirSync(stagingAssetsDir, { recursive: true })
    fs.mkdirSync(path.join(DIST_DIR, 'channels'), { recursive: true })

    // Ensure news.json & maintenance.json exist inside distribution/
    const srcNews = path.join(ROOT, 'release-service', 'storage', 'news.json')
    const dstNews = path.join(DIST_DIR, 'news.json')
    if (fs.existsSync(srcNews) && !fs.existsSync(dstNews)) {
        fs.copyFileSync(srcNews, dstNews)
    }
    const srcMaint = path.join(ROOT, 'release-service', 'storage', 'maintenance.json')
    const dstMaint = path.join(DIST_DIR, 'maintenance.json')
    if (fs.existsSync(srcMaint) && !fs.existsSync(dstMaint)) {
        fs.copyFileSync(srcMaint, dstMaint)
    }

    const manifestFiles = []
    const assetsToUpload = []
    const skipped = []

    // 1. Stage mod JARs for GitHub Release upload (up to 2GB each!)
    const modEntries = fs.readdirSync(modsSourceDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar'))
        .sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of modEntries) {
        if (SERVER_ONLY_MOD_PATTERNS.some((re) => re.test(entry.name))) {
            skipped.push(`mods/${entry.name}`)
            continue
        }
        const cleanName = sanitizeModFileName(entry.name)
        const relPath = `mods/${cleanName}`
        validateManifestPath(relPath)

        const assetName = toGitHubAssetName(cleanName)
        const src = path.join(modsSourceDir, entry.name)
        const stagedPath = path.join(stagingAssetsDir, assetName)
        fs.copyFileSync(src, stagedPath)

        const { sha256, size } = await hashFileSha256(stagedPath)
        const isClientOpt = CLIENT_OPT_MOD_PATTERNS.some((re) => re.test(cleanName))

        assetsToUpload.push(stagedPath)
        manifestFiles.push({
            path: relPath,
            size,
            sha256,
            url: `${releaseDownloadBase}/${encodeURIComponent(assetName)}`,
            class: 'required-mod',
            clientOptimization: isClientOpt,
            required: true
        })
    }

    // 2. Copy small client-safe configs directly into distribution/releases/<ver>/files/config/
    if (fs.existsSync(configsSourceDir)) {
        for (const cf of walkFiles(configsSourceDir)) {
            const baseName = path.basename(cf.relPath)
            if (SERVER_ONLY_CONFIG_PATTERNS.some((re) => re.test(baseName) || re.test(cf.relPath))) {
                skipped.push(`config/${cf.relPath}`)
                continue
            }
            const relPath = `config/${cf.relPath}`
            try {
                validateManifestPath(relPath)
            } catch {
                skipped.push(relPath)
                continue
            }
            const dst = path.join(releaseDistDir, 'files', ...relPath.split('/'))
            fs.mkdirSync(path.dirname(dst), { recursive: true })
            fs.copyFileSync(cf.fullPath, dst)

            const { sha256, size } = await hashFileSha256(dst)
            manifestFiles.push({
                path: relPath,
                size,
                sha256,
                url: `${rawBaseUrl}/releases/${encodeURIComponent(releaseId)}/files/${encodeUrlPath(relPath)}`,
                class: 'managed-config',
                required: true
            })
        }
    }

    // 3. Package bundled client resource packs (.zip)
    //    Small packs (<= 10MB) are stored under distribution/releases/<ver>/files/resourcepacks/
    //    Larger packs (> 10MB) are uploaded as GitHub Release assets automatically.
    const MAX_INLINE_PACK_BYTES = 10 * 1024 * 1024
    let resourcePackCount = 0
    if (resourcePacksSourceDir && fs.existsSync(resourcePacksSourceDir)) {
        const rpEntries = fs.readdirSync(resourcePacksSourceDir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
            .sort((a, b) => a.name.localeCompare(b.name))

        for (const entry of rpEntries) {
            const relPath = `resourcepacks/${entry.name}`
            validateManifestPath(relPath)

            const src = path.join(resourcePacksSourceDir, entry.name)
            const stat = fs.statSync(src)
            let url
            let sha256
            let size

            if (stat.size <= MAX_INLINE_PACK_BYTES) {
                const dst = path.join(releaseDistDir, 'files', 'resourcepacks', entry.name)
                fs.mkdirSync(path.dirname(dst), { recursive: true })
                fs.copyFileSync(src, dst)
                ;({ sha256, size } = await hashFileSha256(dst))
                url = `${rawBaseUrl}/releases/${encodeURIComponent(releaseId)}/files/${encodeUrlPath(relPath)}`
            } else {
                const assetName = toGitHubAssetName(entry.name)
                const stagedPath = path.join(stagingAssetsDir, assetName)
                fs.copyFileSync(src, stagedPath)
                ;({ sha256, size } = await hashFileSha256(stagedPath))
                assetsToUpload.push(stagedPath)
                url = `${releaseDownloadBase}/${encodeURIComponent(assetName)}`
            }

            manifestFiles.push({
                path: relPath,
                size,
                sha256,
                url,
                class: 'optional-client',
                type: 'resourcepack',
                autoEnable: true,
                required: true
            })
            resourcePackCount++
        }
    }

    const managedDirectories = ['mods', 'config']
    if (resourcePackCount > 0) managedDirectories.push('resourcepacks')

    const unsignedManifest = {
        schemaVersion: 1,
        channel,
        release: releaseId,
        createdAt: new Date().toISOString(),
        minecraft,
        neoforge,
        java: javaMajor,
        server: {
            name: serverName,
            host: serverHost,
            port: serverPort
        },
        managedDirectories,
        files: manifestFiles
    }

    validateManifestSchema(unsignedManifest, { allowInsecureHttp: false })
    const signedManifest = signDocument(unsignedManifest, privateKey)
    const manifestPath = path.join(releaseDistDir, 'manifest.json')
    fs.writeFileSync(manifestPath, JSON.stringify(signedManifest, null, 2), 'utf8')
    const { sha256: manifestSha256 } = await hashFileSha256(manifestPath)

    // Update atomic signed channel pointer (channels/stable.json or channels/debug.json)
    const pointerPath = path.join(DIST_DIR, 'channels', `${channel}.json`)
    let previousRelease = null
    let history = []
    if (fs.existsSync(pointerPath)) {
        try {
            const cur = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
            if (cur.release && cur.release !== releaseId) {
                previousRelease = cur.release
                history = [...(cur.history || []).slice(-9), { release: cur.release, replacedAt: new Date().toISOString() }]
            } else {
                previousRelease = cur.previousRelease || null
                history = cur.history || []
            }
        } catch {}
    }

    const unsignedPointer = {
        schemaVersion: 1,
        channel,
        release: releaseId,
        previousRelease,
        manifestUrl: `${rawBaseUrl}/releases/${encodeURIComponent(releaseId)}/manifest.json`,
        manifestSha256,
        minecraft,
        neoforge,
        java: javaMajor,
        promotedAt: new Date().toISOString(),
        history
    }

    validateChannelPointer(unsignedPointer, { allowInsecureHttp: false })
    const signedPointer = signDocument(unsignedPointer, privateKey)
    fs.writeFileSync(pointerPath, JSON.stringify(signedPointer, null, 2), 'utf8')

    console.log(`[GitHubPublish] Prepared release '${releaseId}' for https://github.com/${repo}`)
    console.log(`  Release Base URL : ${rawBaseUrl}`)
    console.log(`  Release assets   : ${assetsToUpload.length} files (GitHub Release tag: ${tag})`)
    console.log(`  Config files     : ${manifestFiles.filter((f) => f.class === 'managed-config').length} files (GitHub repo distribution/)`)
    console.log(`  Resource packs   : ${resourcePackCount} files (bundled client resourcepacks/)`)
    console.log(`  Excluded server  : ${skipped.length} files`)

    if (upload) {
        // Upload mod JAR assets to GitHub Release (creates release if absent, clobbers existing assets if re-run)
        let releaseExists = false
        try {
            execFileSync('gh', ['release', 'view', tag, '--repo', repo], { stdio: 'ignore' })
            releaseExists = true
        } catch {
            releaseExists = false
        }

        if (!releaseExists) {
            runCmd('gh', [
                'release', 'create', tag,
                '--repo', repo,
                '--latest=false',
                '--title', `야르포섭 모드팩 [${channel}] v${releaseId} (MC ${minecraft} / NeoForge ${neoforge})`,
                '--notes', `야르런처 공식 모드팩 (${channel} 채널) v${releaseId}\n- Minecraft: ${minecraft}\n- NeoForge: ${neoforge}\n- Java: ${javaMajor}\n- 서버 주소: ${serverHost}:${serverPort}`
            ])
        }

        // Upload assets in small batches so large 322MB Cobblemon JAR uploads reliably
        for (const assetPath of assetsToUpload) {
            runCmd('gh', ['release', 'upload', tag, assetPath, '--repo', repo, '--clobber'])
        }
        console.log(`[GitHubPublish] Uploaded all ${assetsToUpload.length} mod JARs to GitHub Release ${tag}.`)
    }

    return {
        repo,
        branch,
        tag,
        releaseId,
        rawBaseUrl,
        manifestPath,
        pointerPath,
        assetsToUpload
    }
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    buildAndPublishGitHubRelease({
        repo: args.repo || 'snowmanhead/yarposeop-launcher',
        branch: args.branch || 'main',
        channel: args.channel || 'stable',
        release: args.release || '1.0.0',
        tag: args.tag,
        serverHost: args['server-host'],
        serverPort: args['server-port'],
        modsDir: args['mods-dir'],
        configsDir: args['configs-dir'],
        resourcePacksDir: args['resourcepacks-dir'],
        upload: args['no-upload'] ? false : true
    }).catch((err) => {
        console.error('[GitHubPublish] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { buildAndPublishGitHubRelease }
