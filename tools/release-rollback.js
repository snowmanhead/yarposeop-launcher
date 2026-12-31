#!/usr/bin/env node
'use strict'

const fs = require('fs')
const path = require('path')
const { promoteRelease } = require('./release-promote')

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

async function rollbackRelease(opts = {}) {
    const serviceConfig = JSON.parse(fs.readFileSync(SERVICE_CONFIG_PATH, 'utf8'))
    const channel = opts.channel || 'stable'
    const storageDir = path.resolve(ROOT, 'release-service', opts.storageDir || serviceConfig.storageDir || './storage')
    const pointerPath = path.join(storageDir, 'channels', `${channel}.json`)

    if (!fs.existsSync(pointerPath)) {
        throw new Error(`No active channel pointer found at ${pointerPath}`)
    }

    const current = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
    const targetRelease = opts.to || current.previousRelease
    if (!targetRelease) {
        throw new Error('No previous known-good release recorded. Specify --to <release> explicitly.')
    }

    const reason = opts.reason || '안정성 문제로 이전 정상 빌드로 롤백되었습니다.'
    const rolledPointer = await promoteRelease({
        release: targetRelease,
        channel,
        baseUrl: opts.baseUrl,
        storageDir
    })

    // Notify players in launcher news panel (PDF p.8 Emergency rollback procedure)
    const newsPath = path.join(storageDir, 'news.json')
    let news = { updatedAt: new Date().toISOString(), links: [], items: [] }
    if (fs.existsSync(newsPath)) {
        try {
            news = JSON.parse(fs.readFileSync(newsPath, 'utf8'))
        } catch {
            // fallback to fresh news object
        }
    }
    news.updatedAt = new Date().toISOString()
    news.items = [
        {
            id: `rollback-${Date.now()}`,
            category: 'maintenance',
            pinned: true,
            title: `[긴급 롤백] 클라이언트 버전 ${targetRelease}(으)로 복원`,
            date: new Date().toISOString().slice(0, 10),
            summary: `${current.release} → ${targetRelease} 롤백 완료. 런처를 통해 자동 복구됩니다.`,
            body: `${reason} 런처에서 업데이트 버튼을 누르면 자동으로 정상 버전(${targetRelease})으로 복원됩니다.`
        },
        ...(news.items || [])
    ]
    fs.writeFileSync(newsPath, JSON.stringify(news, null, 2), 'utf8')

    console.log(`[ReleaseRollback] Rolled back '${channel}': ${current.release} -> ${targetRelease}`)
    return rolledPointer
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    rollbackRelease({
        to: args.to,
        channel: args.channel || 'stable',
        reason: args.reason,
        baseUrl: args['base-url']
    }).catch((err) => {
        console.error('[ReleaseRollback] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { rollbackRelease }
