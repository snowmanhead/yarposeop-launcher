#!/usr/bin/env node
'use strict'

const fs = require('fs')
const path = require('path')
const { hashFileSha256, signDocument } = require('../shared/crypto')
const { validateManifestPath } = require('../shared/path-safety')
const { validateManifestSchema } = require('../shared/schema')
const { ensureKeys } = require('./generate-keys')

const ROOT = path.resolve(__dirname, '..')
const SERVICE_CONFIG_PATH = path.join(ROOT, 'release-service', 'config.json')

/**
 * Explicit server-only exclusion rules (PDF p.7 Client Content Classes).
 * Dedicated-server mods, server configs, world data, and secrets are NEVER included.
 */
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

/**
 * Known client-only optimization mods (still included in the required inclusionmodpack 18-mod baseline,
 * tagged with metadata so operators can inspect content classes clearly).
 */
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
    // Normalize stray whitespace before extension (e.g. "sodium-neoforge-0.8.15+mc1.21.11 .jar")
    return name.replace(/\s+\.jar$/i, '.jar').trim()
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

async function buildRelease(opts = {}) {
    const serviceConfig = JSON.parse(fs.readFileSync(SERVICE_CONFIG_PATH, 'utf8'))
    const releaseId = opts.release || '1.0.0'
    const channel = opts.channel || 'stable'
    const minecraft = opts.minecraft || serviceConfig.defaults.minecraft || '1.21.11'
    const neoforge = opts.neoforge || serviceConfig.defaults.neoforge || '21.11.48'
    const javaMajor = Number(opts.java || serviceConfig.defaults.java || 21)
    const baseUrl = (opts.baseUrl || serviceConfig.publicBaseUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '')
    const storageDir = path.resolve(ROOT, 'release-service', opts.storageDir || serviceConfig.storageDir || './storage')
    const modsSourceDir = path.resolve(opts.modsDir || serviceConfig.sourcePaths.clientModpackDir)
    const configsSourceDir = opts.configsDir
        ? path.resolve(opts.configsDir)
        : (serviceConfig.sourcePaths.serverConfigDir ? path.resolve(serviceConfig.sourcePaths.serverConfigDir) : null)
    const resourcePacksSourceDir = opts.resourcePacksDir
        ? path.resolve(opts.resourcePacksDir)
        : (serviceConfig.sourcePaths.resourcePacksDir
            ? path.resolve(ROOT, 'release-service', serviceConfig.sourcePaths.resourcePacksDir)
            : null)
    const includeConfigs = opts.includeConfigs !== false
    const force = Boolean(opts.force)

    if (!fs.existsSync(modsSourceDir)) {
        throw new Error(`Client modpack source directory does not exist: ${modsSourceDir}`)
    }

    const releaseDir = path.join(storageDir, 'releases', releaseId)
    const filesOutDir = path.join(releaseDir, 'files')

    if (fs.existsSync(releaseDir)) {
        if (!force) {
            throw new Error(`Release '${releaseId}' already exists (releases are immutable). Bump release version or pass --force for local rebuild.`)
        }
        fs.rmSync(releaseDir, { recursive: true, force: true })
    }

    fs.mkdirSync(path.join(filesOutDir, 'mods'), { recursive: true })

    const { privateKey } = ensureKeys(false)
    const manifestFiles = []
    const skippedServerOnly = []

    // 1. Package approved client mods (filtering out any server-only jars)
    const modEntries = fs.readdirSync(modsSourceDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar'))
        .sort((a, b) => a.name.localeCompare(b.name))

    if (modEntries.length === 0) {
        throw new Error(`No .jar mod files found in ${modsSourceDir}`)
    }

    for (const entry of modEntries) {
        if (SERVER_ONLY_MOD_PATTERNS.some((re) => re.test(entry.name))) {
            skippedServerOnly.push(`mods/${entry.name}`)
            continue
        }
        const cleanName = sanitizeModFileName(entry.name)
        const relPath = `mods/${cleanName}`
        validateManifestPath(relPath)

        const src = path.join(modsSourceDir, entry.name)
        const dst = path.join(filesOutDir, 'mods', cleanName)
        fs.copyFileSync(src, dst)

        const { sha256, size } = await hashFileSha256(dst)
        const isClientOpt = CLIENT_OPT_MOD_PATTERNS.some((re) => re.test(cleanName))

        manifestFiles.push({
            path: relPath,
            size,
            sha256,
            url: `${baseUrl}/files/${encodeURIComponent(releaseId)}/${encodeUrlPath(relPath)}`,
            class: 'required-mod',
            clientOptimization: isClientOpt,
            required: true
        })
    }

    // 2. Package client-safe managed configuration files (excluding server-only & secrets)
    if (includeConfigs && configsSourceDir && fs.existsSync(configsSourceDir)) {
        const configFiles = walkFiles(configsSourceDir)
        for (const cf of configFiles) {
            const baseName = path.basename(cf.relPath)
            if (SERVER_ONLY_CONFIG_PATTERNS.some((re) => re.test(baseName) || re.test(cf.relPath))) {
                skippedServerOnly.push(`config/${cf.relPath}`)
                continue
            }
            const relPath = `config/${cf.relPath}`
            try {
                validateManifestPath(relPath)
            } catch (err) {
                skippedServerOnly.push(`${relPath} (${err.message})`)
                continue
            }
            const dst = path.join(filesOutDir, ...relPath.split('/'))
            fs.mkdirSync(path.dirname(dst), { recursive: true })
            fs.copyFileSync(cf.fullPath, dst)

            const { sha256, size } = await hashFileSha256(dst)
            manifestFiles.push({
                path: relPath,
                size,
                sha256,
                url: `${baseUrl}/files/${encodeURIComponent(releaseId)}/${encodeUrlPath(relPath)}`,
                class: 'managed-config',
                required: true
            })
        }
    }

    // 3. Package bundled client resource packs (.zip) into resourcepacks/
    let resourcePackCount = 0
    if (resourcePacksSourceDir && fs.existsSync(resourcePacksSourceDir)) {
        const rpEntries = fs.readdirSync(resourcePacksSourceDir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
            .sort((a, b) => a.name.localeCompare(b.name))

        for (const entry of rpEntries) {
            const relPath = `resourcepacks/${entry.name}`
            validateManifestPath(relPath)

            const src = path.join(resourcePacksSourceDir, entry.name)
            const dst = path.join(filesOutDir, 'resourcepacks', entry.name)
            fs.mkdirSync(path.dirname(dst), { recursive: true })
            fs.copyFileSync(src, dst)

            const { sha256, size } = await hashFileSha256(dst)
            manifestFiles.push({
                path: relPath,
                size,
                sha256,
                url: `${baseUrl}/files/${encodeURIComponent(releaseId)}/${encodeUrlPath(relPath)}`,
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
            name: serviceConfig.minecraftServer?.name || '야르포섭',
            host: serviceConfig.minecraftServer?.host || 'yar.mcv.kr',
            port: serviceConfig.minecraftServer?.port || 25565
        },
        managedDirectories,
        files: manifestFiles
    }

    validateManifestSchema(unsignedManifest, { allowInsecureHttp: true })
    const signedManifest = signDocument(unsignedManifest, privateKey)

    const manifestPath = path.join(releaseDir, 'manifest.json')
    fs.writeFileSync(manifestPath, JSON.stringify(signedManifest, null, 2), 'utf8')

    const { sha256: manifestSha256 } = await hashFileSha256(manifestPath)

    console.log(`[ReleaseBuild] Built immutable release '${releaseId}'`)
    console.log(`  Minecraft : ${minecraft}`)
    console.log(`  NeoForge  : ${neoforge}`)
    console.log(`  Java      : ${javaMajor}`)
    console.log(`  Files     : ${manifestFiles.length} artifacts (${manifestFiles.filter((f) => f.class === 'required-mod').length} mods, ${manifestFiles.filter((f) => f.class === 'managed-config').length} configs, ${resourcePackCount} resource packs)`)
    if (skippedServerOnly.length > 0) {
        console.log(`  Excluded  : ${skippedServerOnly.length} server-only files (${skippedServerOnly.join(', ')})`)
    }
    console.log(`  Manifest  : ${manifestPath}`)
    console.log(`  SHA-256   : ${manifestSha256}`)

    return { releaseId, manifestPath, manifestSha256, manifest: signedManifest, skippedServerOnly }
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    buildRelease({
        release: args.release || '1.0.0',
        channel: args.channel || 'stable',
        minecraft: args.minecraft,
        neoforge: args.neoforge,
        java: args.java,
        baseUrl: args['base-url'],
        modsDir: args['mods-dir'],
        configsDir: args['configs-dir'],
        resourcePacksDir: args['resourcepacks-dir'],
        includeConfigs: args['no-configs'] ? false : true,
        force: Boolean(args.force)
    }).catch((err) => {
        console.error('[ReleaseBuild] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { buildRelease }
