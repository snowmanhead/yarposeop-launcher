#!/usr/bin/env node
'use strict'

/**
 * Operator One-Click "Publish Tested Mods to Production (stable)" Tool.
 *
 * After testing mods in the isolated Debug solo-play instance (Start-Debug-Client.cmd):
 * 1. Diffs C:\Users\chae\Desktop\inclusionmodpack against the live Production (stable) manifest
 * 2. Auto-bumps the modpack PATCH version (e.g., 1.0.1 -> 1.0.2, or uses --release <ver>)
 * 3. Publishes immutable release & uploads mod JARs to GitHub Releases
 * 4. Appends Korean patch summary to distribution/news.json
 * 5. Commits & pushes distribution/ to GitHub main -> all players' 야르런처 immediately updates!
 */
const { execFileSync } = require('child_process')
const fs = require('fs')
const path = require('path')
const { hashFileSha256 } = require('../shared/crypto')
const { buildAndPublishGitHubRelease } = require('./release-publish-github')

const ROOT = path.resolve(__dirname, '..')
const DIST_DIR = path.join(ROOT, 'distribution')
const SERVICE_CONFIG_PATH = path.join(ROOT, 'release-service', 'config.json')
const SERVER_ONLY_MOD_PATTERNS = [/^lithium-/i, /^spark-.*server/i, /^chunky-/i, /^bluemap-/i, /^luckperms-/i]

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

function bumpPatchVersion(ver) {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(ver || '').trim())
    if (!m) return '1.0.1'
    return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`
}

function sanitizeModFileName(name) {
    return name.replace(/\s+\.jar$/i, '.jar').trim()
}

async function diffAgainstCurrentProd(modsSourceDir, resourcePacksDir = null) {
    const pointerPath = path.join(DIST_DIR, 'channels', 'stable.json')
    if (!fs.existsSync(pointerPath)) {
        return { currentRelease: null, added: [], modified: [], removed: [] }
    }
    const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
    const manifestPath = path.join(DIST_DIR, 'releases', pointer.release, 'manifest.json')
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))

    const oldTracked = new Map(
        manifest.files
            .filter((f) => f.class === 'required-mod' || String(f.path || '').startsWith('resourcepacks/'))
            .map((f) => [f.path, f])
    )
    const entries = fs.readdirSync(modsSourceDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar'))
        .sort((a, b) => a.name.localeCompare(b.name))

    const seen = new Set()
    const added = []
    const modified = []
    const removed = []

    for (const e of entries) {
        if (SERVER_ONLY_MOD_PATTERNS.some((re) => re.test(e.name))) continue
        const clean = sanitizeModFileName(e.name)
        const rel = `mods/${clean}`
        seen.add(rel)
        const { sha256 } = await hashFileSha256(path.join(modsSourceDir, e.name))
        const prev = oldTracked.get(rel)
        if (!prev) added.push(clean)
        else if (prev.sha256 !== sha256) modified.push(clean)
    }

    if (resourcePacksDir && fs.existsSync(resourcePacksDir)) {
        const rpEntries = fs.readdirSync(resourcePacksDir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
            .sort((a, b) => a.name.localeCompare(b.name))
        for (const e of rpEntries) {
            const rel = `resourcepacks/${e.name}`
            seen.add(rel)
            const { sha256 } = await hashFileSha256(path.join(resourcePacksDir, e.name))
            const prev = oldTracked.get(rel)
            if (!prev) added.push(rel)
            else if (prev.sha256 !== sha256) modified.push(rel)
        }
    }

    for (const [k] of oldTracked) {
        if (!seen.has(k)) removed.push(k.startsWith('resourcepacks/') ? k : path.basename(k))
    }

    return { currentRelease: pointer.release, added, modified, removed }
}

function appendPatchNews(releaseId, diff, note) {
    const newsPaths = [
        path.join(DIST_DIR, 'news.json'),
        path.join(ROOT, 'release-service', 'storage', 'news.json')
    ]
    const changedList = [...diff.added, ...diff.modified]
    const summaryText = note
        || (changedList.length > 0
            ? `변경 모드 반영: ${changedList.join(', ')}`
            : `모드팩 v${releaseId} 업데이트가 반영되었습니다.`)

    const entry = {
        id: `update-${releaseId}`,
        category: 'patch',
        pinned: true,
        title: `모드팩 v${releaseId} 업데이트 안내`,
        date: new Date().toISOString().slice(0, 10),
        summary: summaryText,
        body: `모드팩 v${releaseId} 업데이트가 배포되었습니다. 야르런처에서 '업데이트' 버튼을 누르면 변경된 모드만 자동으로 동기화됩니다. (${summaryText})`
    }

    for (const np of newsPaths) {
        if (!fs.existsSync(np)) continue
        const news = JSON.parse(fs.readFileSync(np, 'utf8'))
        news.updatedAt = new Date().toISOString()
        news.items = (news.items || []).map((it) => ({ ...it, pinned: false }))
        news.items.unshift(entry)
        fs.writeFileSync(np, JSON.stringify(news, null, 2), 'utf8')
    }
}

async function publishToProd(opts = {}) {
    const serviceConfig = JSON.parse(fs.readFileSync(SERVICE_CONFIG_PATH, 'utf8'))
    const repo = opts.repo || 'snowmanhead/yarposeop-launcher'
    const modsDir = path.resolve(opts.modsDir || serviceConfig.sourcePaths.clientModpackDir)
    const resourcePacksDir = opts.resourcePacksDir
        ? path.resolve(opts.resourcePacksDir)
        : (serviceConfig.sourcePaths.resourcePacksDir
            ? path.resolve(ROOT, 'release-service', serviceConfig.sourcePaths.resourcePacksDir)
            : null)

    console.log('====================================================')
    console.log('  야르포섭 운영 서버 모드팩 자동 반영 (GitHub)')
    console.log('====================================================')

    const diff = await diffAgainstCurrentProd(modsDir, resourcePacksDir)
    const nextRelease = opts.release || bumpPatchVersion(diff.currentRelease)

    console.log(`  현재 운영 버전 : v${diff.currentRelease || '없음'}`)
    console.log(`  신규 배포 버전 : v${nextRelease}`)
    console.log(`  추가/신규 모드 : ${diff.added.length > 0 ? diff.added.join(', ') : '없음'}`)
    console.log(`  파일 수정 모드 : ${diff.modified.length > 0 ? diff.modified.join(', ') : '없음'}`)
    console.log(`  제거된 구버전  : ${diff.removed.length > 0 ? diff.removed.join(', ') : '없음'}`)
    console.log('')

    if (!opts.force && diff.added.length === 0 && diff.modified.length === 0 && diff.removed.length === 0) {
        console.log('[PublishProd] 현재 운영 모드팩과 차이가 없습니다. 강제 재배포하려면 --force를 지정하세요.')
        return { skipped: true }
    }

    if (opts.dryRun) {
        console.log('[PublishProd] --dry-run 완료 (실제 업로드/푸시 생략).')
        return { dryRun: true, nextRelease, diff }
    }

    await buildAndPublishGitHubRelease({
        repo,
        branch: 'main',
        channel: 'stable',
        release: nextRelease,
        modsDir,
        resourcePacksDir,
        upload: true
    })

    appendPatchNews(nextRelease, diff, opts.note)

    execFileSync('git', ['add', 'distribution', 'release-service/storage/news.json'], { cwd: ROOT, stdio: 'inherit' })
    execFileSync('git', ['commit', '-m', `Publish modpack v${nextRelease} to production`], { cwd: ROOT, stdio: 'inherit' })
    execFileSync('git', ['push', 'origin', 'main'], { cwd: ROOT, stdio: 'inherit' })

    console.log(`\n[PublishProd] 완료! 이제 모든 플레이어의 야르런처에서 v${nextRelease} 업데이트가 자동으로 표시됩니다.`)
    return { published: true, release: nextRelease, diff }
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    publishToProd({
        repo: args.repo,
        release: args.release,
        modsDir: args['mods-dir'],
        resourcePacksDir: args['resourcepacks-dir'],
        note: args.note,
        force: Boolean(args.force),
        dryRun: Boolean(args['dry-run'])
    }).catch((err) => {
        console.error('[PublishProd] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { publishToProd, diffAgainstCurrentProd, bumpPatchVersion }
