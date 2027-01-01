#!/usr/bin/env node
'use strict'

/**
 * Promote an existing immutable release in distribution/releases/<ver>/ to a target channel
 * (e.g., promote a verified debug build to stable, or point debug to an existing release).
 */
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const { hashFileSha256, signDocument, verifyDocument } = require('../shared/crypto')
const { validateChannelPointer } = require('../shared/schema')
const { ensureKeys } = require('./generate-keys')

const ROOT = path.resolve(__dirname, '..')
const DIST_DIR = path.join(ROOT, 'distribution')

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

async function promoteGitHubChannel(opts = {}) {
    const repo = opts.repo || 'snowmanhead/yarposeop-launcher'
    const branch = opts.branch || 'main'
    const channel = opts.channel || 'stable'
    const releaseId = opts.release
    if (!releaseId) throw new Error('Missing --release <version>')

    const manifestPath = path.join(DIST_DIR, 'releases', releaseId, 'manifest.json')
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`Immutable release manifest not found: ${manifestPath}`)
    }

    const { publicKey, privateKey } = ensureKeys(false)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const sigCheck = verifyDocument(manifest, publicKey)
    if (!sigCheck.valid) {
        throw new Error(`Refusing to promote unsigned/invalid manifest: ${sigCheck.reason}`)
    }

    const { sha256: manifestSha256 } = await hashFileSha256(manifestPath)
    const rawBaseUrl = `https://raw.githubusercontent.com/${repo}/${branch}/distribution`

    const pointerPath = path.join(DIST_DIR, 'channels', `${channel}.json`)
    fs.mkdirSync(path.dirname(pointerPath), { recursive: true })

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
        minecraft: manifest.minecraft,
        neoforge: manifest.neoforge,
        java: manifest.java,
        promotedAt: new Date().toISOString(),
        history
    }

    validateChannelPointer(unsignedPointer, { allowInsecureHttp: false })
    const signed = signDocument(unsignedPointer, privateKey)
    fs.writeFileSync(pointerPath, JSON.stringify(signed, null, 2), 'utf8')

    console.log(`[GitHubPromote] Channel '${channel}' now points to release '${releaseId}'`)
    if (previousRelease) console.log(`  Previous release preserved for rollback: ${previousRelease}`)

    if (opts.push) {
        execFileSync('git', ['add', `distribution/channels/${channel}.json`], { cwd: ROOT, stdio: 'inherit' })
        execFileSync('git', ['commit', '-m', `Promote release v${releaseId} to ${channel} channel`], { cwd: ROOT, stdio: 'inherit' })
        execFileSync('git', ['push', 'origin', branch], { cwd: ROOT, stdio: 'inherit' })
    }

    return signed
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    promoteGitHubChannel({
        repo: args.repo || 'snowmanhead/yarposeop-launcher',
        branch: args.branch || 'main',
        channel: args.channel || 'stable',
        release: args.release,
        push: Boolean(args.push)
    }).catch((err) => {
        console.error('[GitHubPromote] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { promoteGitHubChannel }
