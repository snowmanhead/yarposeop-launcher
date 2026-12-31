#!/usr/bin/env node
'use strict'

/**
 * Static CDN Export CLI (Cloudflare R2 / Google Cloud Storage / GitHub Pages).
 * Copies storage/ to an output directory, rewrites all manifest/channel URLs to the target HTTPS CDN URL,
 * and re-signs both manifests and channel pointers with the operator Ed25519 private key.
 */
const fs = require('fs')
const path = require('path')
const { hashFileSha256, signDocument, stripSignature } = require('../shared/crypto')
const { validateManifestSchema, validateChannelPointer } = require('../shared/schema')
const { ensureKeys } = require('./generate-keys')

const ROOT = path.resolve(__dirname, '..')
const SERVICE_CONFIG_PATH = path.join(ROOT, 'release-service', 'config.json')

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

function copyDirRecursive(src, dst) {
    fs.mkdirSync(dst, { recursive: true })
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name)
        const d = path.join(dst, entry.name)
        if (entry.isDirectory()) {
            copyDirRecursive(s, d)
        } else {
            fs.copyFileSync(s, d)
        }
    }
}

function encodeUrlPath(relPath) {
    return relPath.split('/').map(encodeURIComponent).join('/')
}

async function exportForCdn(opts = {}) {
    const cdnUrl = (opts.cdnUrl || '').replace(/\/+$/, '')
    if (!cdnUrl || !cdnUrl.startsWith('https://')) {
        throw new Error('CDN export requires an HTTPS --cdn-url (e.g., --cdn-url https://cdn.yar.mcv.kr)')
    }
    const serviceConfig = JSON.parse(fs.readFileSync(SERVICE_CONFIG_PATH, 'utf8'))
    const storageDir = path.resolve(ROOT, 'release-service', serviceConfig.storageDir || './storage')
    const outDir = path.resolve(opts.outDir || path.join(ROOT, 'cdn-export'))

    if (fs.existsSync(outDir)) {
        fs.rmSync(outDir, { recursive: true, force: true })
    }
    copyDirRecursive(storageDir, outDir)

    const { privateKey } = ensureKeys(false)
    const releasesDir = path.join(outDir, 'releases')
    const manifestHashes = {}

    if (fs.existsSync(releasesDir)) {
        for (const entry of fs.readdirSync(releasesDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue
            const releaseId = entry.name
            const manifestPath = path.join(releasesDir, releaseId, 'manifest.json')
            if (!fs.existsSync(manifestPath)) continue

            const raw = stripSignature(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
            raw.files = raw.files.map((f) => ({
                ...f,
                url: `${cdnUrl}/releases/${encodeURIComponent(releaseId)}/files/${encodeUrlPath(f.path)}`
            }))
            validateManifestSchema(raw, { allowInsecureHttp: false })
            const signed = signDocument(raw, privateKey)
            fs.writeFileSync(manifestPath, JSON.stringify(signed, null, 2), 'utf8')
            const { sha256 } = await hashFileSha256(manifestPath)
            manifestHashes[releaseId] = sha256
        }
    }

    const channelsDir = path.join(outDir, 'channels')
    if (fs.existsSync(channelsDir)) {
        for (const entry of fs.readdirSync(channelsDir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue
            const chPath = path.join(channelsDir, entry.name)
            const raw = stripSignature(JSON.parse(fs.readFileSync(chPath, 'utf8')))
            raw.manifestUrl = `${cdnUrl}/releases/${encodeURIComponent(raw.release)}/manifest.json`
            if (manifestHashes[raw.release]) {
                raw.manifestSha256 = manifestHashes[raw.release]
            }
            validateChannelPointer(raw, { allowInsecureHttp: false })
            const signed = signDocument(raw, privateKey)
            fs.writeFileSync(chPath, JSON.stringify(signed, null, 2), 'utf8')
        }
    }

    console.log(`[CDN Export] Exported static HTTPS CDN bundle to ${outDir}`)
    console.log(`  CDN Base URL : ${cdnUrl}`)
    console.log(`  Upload this entire directory to Cloudflare R2, Google Cloud Storage, or GitHub Pages.`)
    return { outDir, cdnUrl }
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    exportForCdn({
        cdnUrl: args['cdn-url'],
        outDir: args.out
    }).catch((err) => {
        console.error('[CDN Export] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { exportForCdn }
