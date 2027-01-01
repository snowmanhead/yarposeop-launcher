#!/usr/bin/env node
'use strict'

/**
 * Operator-Only Debug Instance Launcher (Solo Play / Local Mod Testing).
 *
 * - Runs completely isolated in %LOCALAPPDATA%\YarposeopLauncher\instances\yarposeop-debug
 * - NEVER touches the player Production instance (instances/yarposeop) or GitHub stable channel!
 * - Syncs mods directly from C:\Users\chae\Desktop\inclusionmodpack (or --mods-dir) into the debug instance,
 *   automatically cleaning up old/removed mod JARs to prevent NeoForge duplicate modId crashes.
 * - Defaults Minecraft language to Korean (lang:ko_kr) for brand-new solo debug worlds.
 * - Streams live game logs to console for instant debugging.
 */
const fs = require('fs')
const path = require('path')
const { hashFileSha256 } = require('../shared/crypto')
const { YarConfigManager } = require('../launcher/app/assets/js/yarposeop/config')
const { resolveRuntimePaths, ensureRuntimeLayout } = require('../launcher/app/assets/js/yarposeop/paths')
const { YarLogger } = require('../launcher/app/assets/js/yarposeop/logger')
const { ensureJavaRuntime } = require('../launcher/app/assets/js/yarposeop/java-manager')
const { NeoForgeAdapter, ensureDefaultOptionsTxt, ensureResourcePacksEnabled } = require('../launcher/app/assets/js/yarposeop/neoforge-adapter')
const { ensureFreshMicrosoftSession } = require('../launcher/app/assets/js/yarposeop/ms-auth')
const { DEFAULT_MINECRAFT_VERSION, DEFAULT_NEOFORGE_VERSION, DEFAULT_JAVA_MAJOR } = require('../launcher/app/assets/js/yarposeop/constants')

const ROOT = path.resolve(__dirname, '..')
const SERVICE_CONFIG_PATH = path.join(ROOT, 'release-service', 'config.json')

const SERVER_ONLY_MOD_PATTERNS = [/^lithium-/i, /^spark-.*server/i, /^chunky-/i, /^bluemap-/i, /^luckperms-/i]
const SERVER_ONLY_CONFIG_PATTERNS = [/-server\.toml$/i, /^lithium\.properties$/i, /^fml\.toml$/i, /secret/i, /token/i, /credential/i, /password/i]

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

function walkFiles(baseDir, currentDir = baseDir) {
    const out = []
    if (!fs.existsSync(currentDir)) return out
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
        const full = path.join(currentDir, entry.name)
        if (entry.isDirectory()) out.push(...walkFiles(baseDir, full))
        else if (entry.isFile()) out.push({ fullPath: full, relPath: path.relative(baseDir, full).replace(/\\/g, '/') })
    }
    return out
}

function copyDirIfMissing(srcDir, dstDir) {
    if (!fs.existsSync(srcDir)) return 0
    let copied = 0
    for (const f of walkFiles(srcDir)) {
        const dst = path.join(dstDir, ...f.relPath.split('/'))
        if (!fs.existsSync(dst)) {
            fs.mkdirSync(path.dirname(dst), { recursive: true })
            fs.copyFileSync(f.fullPath, dst)
            copied++
        }
    }
    return copied
}

async function syncLocalModsToDebug(modsSourceDir, configsSourceDir, debugPaths, resourcePacksSourceDir = null) {
    if (!fs.existsSync(modsSourceDir)) {
        throw new Error(`모드팩 소스 폴더를 찾을 수 없습니다: ${modsSourceDir}`)
    }

    const expectedMods = new Set()
    let updatedMods = 0
    let unchangedMods = 0

    const entries = fs.readdirSync(modsSourceDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar'))
        .sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
        if (SERVER_ONLY_MOD_PATTERNS.some((re) => re.test(entry.name))) continue
        const cleanName = sanitizeModFileName(entry.name)
        expectedMods.add(cleanName.toLowerCase())

        const src = path.join(modsSourceDir, entry.name)
        const dst = path.join(debugPaths.modsDir, cleanName)
        let needsCopy = !fs.existsSync(dst)
        if (!needsCopy) {
            const sStat = fs.statSync(src)
            const dStat = fs.statSync(dst)
            if (sStat.size !== dStat.size) {
                needsCopy = true
            } else {
                const [sh, dh] = await Promise.all([hashFileSha256(src), hashFileSha256(dst)])
                if (sh.sha256 !== dh.sha256) needsCopy = true
            }
        }
        if (needsCopy) {
            fs.copyFileSync(src, dst)
            updatedMods++
        } else {
            unchangedMods++
        }
    }

    // Remove obsolete mod JARs from debug mods/ so duplicate modId never crashes NeoForge
    let removedMods = 0
    for (const existing of fs.readdirSync(debugPaths.modsDir, { withFileTypes: true })) {
        if (existing.isFile() && existing.name.toLowerCase().endsWith('.jar')) {
            if (!expectedMods.has(existing.name.toLowerCase())) {
                fs.unlinkSync(path.join(debugPaths.modsDir, existing.name))
                removedMods++
            }
        }
    }

    // Sync client-safe configs
    let copiedConfigs = 0
    if (configsSourceDir && fs.existsSync(configsSourceDir)) {
        for (const cf of walkFiles(configsSourceDir)) {
            const base = path.basename(cf.relPath)
            if (SERVER_ONLY_CONFIG_PATTERNS.some((re) => re.test(base) || re.test(cf.relPath))) continue
            const dst = path.join(debugPaths.configDir, ...cf.relPath.split('/'))
            fs.mkdirSync(path.dirname(dst), { recursive: true })
            fs.copyFileSync(cf.fullPath, dst)
            copiedConfigs++
        }
    }

    // Sync bundled client resource packs & auto-enable in debug options.txt
    const syncedResourcePacks = []
    if (resourcePacksSourceDir && fs.existsSync(resourcePacksSourceDir)) {
        fs.mkdirSync(debugPaths.resourcepacksDir, { recursive: true })
        const rpEntries = fs.readdirSync(resourcePacksSourceDir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip'))
            .sort((a, b) => a.name.localeCompare(b.name))
        for (const entry of rpEntries) {
            const src = path.join(resourcePacksSourceDir, entry.name)
            const dst = path.join(debugPaths.resourcepacksDir, entry.name)
            fs.copyFileSync(src, dst)
            syncedResourcePacks.push(entry.name)
        }
        if (syncedResourcePacks.length > 0) {
            ensureResourcePacksEnabled(debugPaths.optionsTxtPath, syncedResourcePacks)
        }
    }

    return { totalMods: expectedMods.size, updatedMods, unchangedMods, removedMods, copiedConfigs, syncedResourcePacks }
}

async function runDebugLauncher(opts = {}) {
    const serviceConfig = JSON.parse(fs.readFileSync(SERVICE_CONFIG_PATH, 'utf8'))
    const mcVersion = opts.minecraft || serviceConfig.defaults?.minecraft || DEFAULT_MINECRAFT_VERSION
    const neoforgeVersion = opts.neoforge || serviceConfig.defaults?.neoforge || DEFAULT_NEOFORGE_VERSION
    const javaMajor = Number(opts.java || serviceConfig.defaults?.java || DEFAULT_JAVA_MAJOR)
    const modsDir = path.resolve(opts.modsDir || serviceConfig.sourcePaths.clientModpackDir)
    const configsDir = opts.configsDir ? path.resolve(opts.configsDir) : path.resolve(serviceConfig.sourcePaths.serverConfigDir)
    const resourcePacksDir = opts.resourcePacksDir
        ? path.resolve(opts.resourcePacksDir)
        : (serviceConfig.sourcePaths.resourcePacksDir
            ? path.resolve(ROOT, 'release-service', serviceConfig.sourcePaths.resourcePacksDir)
            : null)

    const configManager = new YarConfigManager(opts.dataRoot)
    const prodPaths = resolveRuntimePaths(configManager.paths.root, 'prod')
    const debugPaths = ensureRuntimeLayout(resolveRuntimePaths(configManager.paths.root, 'debug'))
    const logger = new YarLogger(debugPaths.launcherLogsDir)

    console.log('====================================================')
    console.log('  야르포섭 운영자 전용 디버그 인스턴스 (솔로 테스트)')
    console.log('====================================================')
    console.log(`  운영 인스턴스 (미변경) : ${prodPaths.instanceDir}`)
    console.log(`  디버그 인스턴스 (격리) : ${debugPaths.instanceDir}`)
    console.log(`  모드 소스 폴더         : ${modsDir}`)
    console.log(`  런타임                 : MC ${mcVersion} / NeoForge ${neoforgeVersion} / Java ${javaMajor}`)
    console.log('')

    // Optional --fresh-world: clear debug saves only (NEVER touches prod saves!)
    if (opts.freshWorld) {
        console.log('[Debug] --fresh-world 지정: 디버그 전용 세이브 폴더(saves)를 초기화합니다...')
        fs.rmSync(debugPaths.savesDir, { recursive: true, force: true })
        fs.mkdirSync(debugPaths.savesDir, { recursive: true })
    }

    // 1. Java 21 check
    const javaInfo = await ensureJavaRuntime(debugPaths, javaMajor, configManager.data.javaPath, (p) => {
        if (p?.message) console.log(`[Java] ${p.message}`)
    }, logger)
    console.log(`[1/4] Java 확인: ${javaInfo.rawVersion} (${javaInfo.path})`)

    // 2. Seed assets from local Production instance if available (avoids re-downloading 450MB from Mojang!)
    if (fs.existsSync(prodPaths.assetsDir)) {
        const seededAssets = copyDirIfMissing(prodPaths.assetsDir, debugPaths.assetsDir)
        if (seededAssets > 0) {
            console.log(`[2/4] 기존 운영 에셋 캐시에서 ${seededAssets}개 리소스를 디버그 인스턴스로 빠르게 복사했습니다.`)
        }
    }

    // 3. Ensure Minecraft + NeoForge runtime inside isolated yarposeop-debug instance
    const adapter = new NeoForgeAdapter({ paths: debugPaths, logger })
    console.log('[2/4] 디버그 격리 인스턴스에 Minecraft / NeoForge 런타임 확인 중...')
    await adapter.prepareRuntime({
        mcVersion,
        neoforgeVersion,
        javaCliPath: javaInfo.cliPath,
        skipAssets: Boolean(opts.skipAssets),
        server: { name: '로컬 디버그 서버', host: 'localhost', port: 25565 }
    }, (p) => {
        if (p?.message) console.log(`      ${p.message}`)
    })
    ensureDefaultOptionsTxt(debugPaths.optionsTxtPath)

    // 4. Sync local mods, configs & bundled resource packs directly into debug instance
    console.log('[3/4] 로컬 inclusionmodpack 모드·설정·리소스팩 동기화 중...')
    const syncRes = await syncLocalModsToDebug(modsDir, configsDir, debugPaths, resourcePacksDir)
    console.log(`      모드 총 ${syncRes.totalMods}개 (갱신 ${syncRes.updatedMods}, 유지 ${syncRes.unchangedMods}, 구버전 삭제 ${syncRes.removedMods}) | 설정 ${syncRes.copiedConfigs}개 | 리소스팩 ${syncRes.syncedResourcePacks.length}개`)

    if (opts.prepareOnly) {
        console.log('[Debug] --prepare-only 완료. 게임 실행 없이 종료합니다.')
        return { debugPaths, syncRes }
    }

    // 5. Resolve account (reuse Microsoft login if available, or clean offline solo-debug profile)
    let account = null
    if (!opts.offline) {
        account = await ensureFreshMicrosoftSession(configManager, logger)
    }
    if (!account) {
        console.log('[4/4] 오프라인 솔로 디버그 계정(YarDebugDev)으로 실행합니다.')
        account = {
            displayName: 'YarDebugDev',
            uuid: '00000000000000000000000000000001',
            accessToken: 'debug-offline-token',
            xuid: ''
        }
    } else {
        console.log(`[4/4] 로그인 계정(${account.displayName})으로 디버그 인스턴스를 실행합니다.`)
    }

    console.log('      싱글플레이 -> "새로운 세계 만들기"로 모드를 자유롭게 테스트하세요!')
    console.log('      테스트가 끝나면 Publish-Mods-To-Prod.cmd 로 운영 서버에 바로 반영할 수 있습니다.\n')

    await new Promise((resolve) => {
        adapter.launchGame({
            javaExecPath: javaInfo.path,
            mcVersion,
            neoforgeVersion,
            account,
            memory: configManager.data.memory,
            windowConfig: configManager.data.window,
            launcherVersion: 'debug',
            onLog: (stream, text) => {
                if (stream === 'stderr') process.stderr.write(text)
                else process.stdout.write(text)
            },
            onExit: (exitInfo) => {
                console.log(`\n[Debug] 디버그 마인크래프트 종료 (code=${exitInfo.code})`)
                resolve(exitInfo)
            }
        })
    })
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    runDebugLauncher({
        modsDir: args['mods-dir'],
        configsDir: args['configs-dir'],
        resourcePacksDir: args['resourcepacks-dir'],
        freshWorld: Boolean(args['fresh-world']),
        offline: Boolean(args.offline),
        prepareOnly: Boolean(args['prepare-only']),
        skipAssets: Boolean(args['skip-assets'])
    }).catch((err) => {
        console.error('[DebugLauncher] ERROR:', err.message)
        process.exit(1)
    })
}

module.exports = { runDebugLauncher, syncLocalModsToDebug }
