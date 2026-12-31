#!/usr/bin/env node
'use strict'

const fs = require('fs')
const path = require('path')
const { hashFileSha256, signDocument, verifyDocument } = require('../shared/crypto')
const { validateChannelPointer, validateManifestSchema } = require('../shared/schema')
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

async function promoteRelease(opts = {}) {
    const serviceConfig = JSON.parse(fs.readFileSync(SERVICE_CONFIG_PATH, 'utf8'))
    const releaseId = opts.release
    if (!releaseId) {
        throw new Error('Missing --release <version> (e.g., --release 1.0.0)')
    }
    const channel = opts.channel || 'stable'
    const baseUrl = (opts.baseUrl || serviceConfig.publicBaseUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '')
    const storageDir = path.resolve(ROOT, 'release-service', opts.storageDir || serviceConfig.storageDir || './storage')

    const manifestPath = path.join(storageDir, 'releases', releaseId, 'manifest.json')
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`Release manifest not found: ${manifestPath}`)
    }

    const { publicKey, privateKey } = ensureKeys(false)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const sigCheck = verifyDocument(manifest, publicKey)
    if (!sigCheck.valid) {
        throw new Error(`Refusing to promote unsigned/invalid release '${releaseId}': ${sigCheck.reason}`)
    }
    validateManifestSchema(manifest, { allowInsecureHttp: true })

    const { sha256: manifestSha256 } = await hashFileSha256(manifestPath)

    const channelsDir = path.join(storageDir, 'channels')
    fs.mkdirSync(channelsDir, { recursive: true })
    const pointerPath = path.join(channelsDir, `${channel}.json`)

    let previousRelease = null
    let history = []
    if (fs.existsSync(pointerPath)) {
        try {
            const current = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
            if (current.release && current.release !== releaseId) {
                previousRelease = current.release
            } else if (current.previousRelease) {
                previousRelease = current.previousRelease
            }
            if (Array.isArray(current.history)) {
                history = current.history.slice(-9)
            }
            if (current.release && current.release !== releaseId) {
                history.push({
                    release: current.release,
                    replacedAt: new Date().toISOString()
                })
            }
        } catch {
            // ignore corrupted old pointer
        }
    }

    const unsignedPointer = {
        schemaVersion: 1,
        channel,
        release: releaseId,
        previousRelease,
        manifestUrl: `${baseUrl}/releases/${encodeURIComponent(releaseId)}/manifest.json`,
        manifestSha256,
        minecraft: manifest.minecraft,
        neoforge: manifest.neoforge,
        java: manifest.java,
        promotedAt: new Date().toISOString(),
        history
    }

    validateChannelPointer(unsignedPointer, { allowInsecureHttp: true })
    const signedPointer = signDocument(unsignedPointer, privateKey)

    // Atomic pointer swap via temp file + rename
    const tmpPath = `${pointerPath}.tmp.${Date.now()}`
    fs.writeFileSync(tmpPath, JSON.stringify(signedPointer, null, 2), 'utf8')
    fs.renameSync(tmpPath, pointerPath)

    console.log(`[ReleasePromote] Channel '${channel}' now points to release '${releaseId}'`)
    if (previousRelease) {
        console.log(`  Previous known-good release retained for rollback: ${previousRelease}`)
    }
    return signedPointer
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    promoteRelease({
        release: args.release || '1.0.0',
        channel: args.channel || 'stable',
        baseUrl: args['base-url']
    }).catch((err) => {
        console.error('[ReleasePromote] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { promoteRelease }
