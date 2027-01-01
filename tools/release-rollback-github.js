#!/usr/bin/env node
'use strict'

const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const { hashFileSha256, signDocument } = require('../shared/crypto')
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

async function rollbackGitHub(opts = {}) {
    const channel = opts.channel || 'stable'
    const pointerPath = path.join(DIST_DIR, 'channels', `${channel}.json`)
    if (!fs.existsSync(pointerPath)) {
        throw new Error(`No GitHub channel pointer found at ${pointerPath}`)
    }
    const current = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
    const targetRelease = opts.to || current.previousRelease
    if (!targetRelease) {
        throw new Error('No previousRelease recorded. Pass --to <version>.')
    }

    const manifestPath = path.join(DIST_DIR, 'releases', targetRelease, 'manifest.json')
    if (!fs.existsSync(manifestPath)) {
        throw new Error(`Target release manifest not found: ${manifestPath}`)
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const { sha256: manifestSha256 } = await hashFileSha256(manifestPath)
    const { privateKey } = ensureKeys(false)

    const baseUrl = current.manifestUrl.replace(/\/releases\/[^/]+\/manifest\.json$/, '')
    const unsignedPointer = {
        schemaVersion: 1,
        channel,
        release: targetRelease,
        previousRelease: current.release,
        manifestUrl: `${baseUrl}/releases/${encodeURIComponent(targetRelease)}/manifest.json`,
        manifestSha256,
        minecraft: manifest.minecraft,
        neoforge: manifest.neoforge,
        java: manifest.java,
        promotedAt: new Date().toISOString(),
        history: [...(current.history || []).slice(-9), { release: current.release, replacedAt: new Date().toISOString() }]
    }

    validateChannelPointer(unsignedPointer, { allowInsecureHttp: false })
    const signed = signDocument(unsignedPointer, privateKey)
    fs.writeFileSync(pointerPath, JSON.stringify(signed, null, 2), 'utf8')

    // Append rollback notice to distribution/news.json
    const newsPath = path.join(DIST_DIR, 'news.json')
    let news = { updatedAt: new Date().toISOString(), links: [], items: [] }
    if (fs.existsSync(newsPath)) {
        news = JSON.parse(fs.readFileSync(newsPath, 'utf8'))
    }
    news.updatedAt = new Date().toISOString()
    news.items = [
        {
            id: `rollback-${Date.now()}`,
            category: 'maintenance',
            pinned: true,
            title: `[긴급 롤백] 모드팩 v${targetRelease}(으)로 복원`,
            date: new Date().toISOString().slice(0, 10),
            summary: `${current.release} → ${targetRelease} 롤백 완료`,
            body: opts.reason || `안정성 문제로 v${targetRelease} 버전으로 롤백되었습니다. 런처에서 업데이트를 눌러 자동 복원하세요.`
        },
        ...(news.items || [])
    ]
    fs.writeFileSync(newsPath, JSON.stringify(news, null, 2), 'utf8')

    if (opts.push) {
        execFileSync('git', ['add', `distribution/channels/${channel}.json`, 'distribution/news.json'], { cwd: ROOT, stdio: 'inherit' })
        execFileSync('git', ['commit', '-m', `Rollback ${channel} channel to v${targetRelease}`], { cwd: ROOT, stdio: 'inherit' })
        execFileSync('git', ['push', 'origin', 'main'], { cwd: ROOT, stdio: 'inherit' })
    }

    console.log(`[GitHubRollback] Reverted '${channel}' pointer: ${current.release} -> ${targetRelease}`)
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    rollbackGitHub({ channel: args.channel || 'stable', to: args.to, reason: args.reason, push: Boolean(args.push) }).catch((err) => {
        console.error('[GitHubRollback] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { rollbackGitHub }
