'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const AdmZip = require('../launcher/node_modules/adm-zip')

const ROOT = path.resolve(__dirname, '..')
const { createReleaseServer } = require('../release-service/server')
const { signDocument, verifyDocument, hashFileSha256 } = require('../shared/crypto')
const { validateManifestPath, validateArtifactUrl } = require('../shared/path-safety')
const { pingMinecraftServer } = require('../shared/mc-ping')
const { ensureKeys } = require('../tools/generate-keys')

const { resolveRuntimePaths, ensureRuntimeLayout, assertNotStandardMinecraftDir } = require('../launcher/app/assets/js/yarposeop/paths')
const { YarLogger } = require('../launcher/app/assets/js/yarposeop/logger')
const { SyncManager } = require('../launcher/app/assets/js/yarposeop/sync-manager')
const { detectJavaRuntime } = require('../launcher/app/assets/js/yarposeop/java-manager')
const { NeoForgeAdapter, ensureResourcePacksEnabled } = require('../launcher/app/assets/js/yarposeop/neoforge-adapter')
const { exportDiagnosticBundle } = require('../launcher/app/assets/js/yarposeop/diagnostics')
const { resolveLauncherButtonState } = require('../launcher/app/assets/js/yarposeop/state-machine')

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function runTest(name, fn) {
    const start = Date.now()
    try {
        await fn()
        console.log(`  [PASS] ${name} (${Date.now() - start}ms)`)
    } catch (err) {
        console.error(`  [FAIL] ${name}`)
        console.error(err)
        process.exitCode = 1
        throw err
    }
}

async function main() {
    console.log('=== Yarposeop Launcher Integration & Acceptance Test Suite ===\n')

    const { publicKey, privateKey } = ensureKeys(false)

    // 1. Instance isolation & Path safety
    await runTest('1. Instance isolation & manifest path/URL safety rules', async () => {
        const stdMc = path.join(process.env.APPDATA || os.homedir(), '.minecraft')
        assert.throws(() => assertNotStandardMinecraftDir(stdMc), /\.minecraft/)
        assert.throws(() => assertNotStandardMinecraftDir(path.join(stdMc, 'sub')), /\.minecraft/)

        assert.throws(() => validateManifestPath('../evil.jar'), /traversal/i)
        assert.throws(() => validateManifestPath('mods/../../evil.jar'), /traversal/i)
        assert.throws(() => validateManifestPath('C:\\Windows\\evil.jar'), /Absolute|drive/i)
        assert.throws(() => validateManifestPath('mods/malware.exe'), /executable/i)
        assert.throws(() => validateManifestPath('config/run.bat'), /executable/i)
        assert.throws(() => validateManifestPath('saves/world/level.dat'), /not an approved/i)

        const ok = validateManifestPath('mods/Cobblemon-neoforge-1.8.4.9+1.21.11.jar', 'C:\\Temp\\Inst')
        assert.strictEqual(ok.normalized, 'mods/Cobblemon-neoforge-1.8.4.9+1.21.11.jar')

        assert.throws(() => validateArtifactUrl('http://evil.example.com/mod.jar'), /HTTPS/)
        assert.strictEqual(validateArtifactUrl('https://cdn.yar.mcv.kr/mod.jar'), 'https://cdn.yar.mcv.kr/mod.jar')
        assert.strictEqual(validateArtifactUrl('http://127.0.0.1:8787/channels/stable.json'), 'http://127.0.0.1:8787/channels/stable.json')
    })

    // 2. Cryptographic signature verification
    await runTest('2. Ed25519 signature authenticity & tamper rejection', async () => {
        const pointerPath = path.join(ROOT, 'release-service', 'storage', 'channels', 'stable.json')
        const pointer = JSON.parse(fs.readFileSync(pointerPath, 'utf8'))
        assert.strictEqual(verifyDocument(pointer, publicKey).valid, true)

        const tampered = { ...pointer, release: '9.9.9-hacked' }
        assert.strictEqual(verifyDocument(tampered, publicKey).valid, false)
    })

    // 3. UI state machine & strict Play button guard
    await runTest('3. UI Button & Status Logic (all 7 labels + never enable 플레이 prematurely)', async () => {
        assert.strictEqual(resolveLauncherButtonState({ isInstalled: false, signedIn: true }).label, '게임 설치')
        assert.strictEqual(resolveLauncherButtonState({ installing: true, signedIn: true }).label, '설치 중')
        assert.strictEqual(resolveLauncherButtonState({ installing: true, signedIn: true }).canPlay, false)
        assert.strictEqual(resolveLauncherButtonState({ updating: true, signedIn: true }).label, '업데이트 중')
        assert.strictEqual(resolveLauncherButtonState({ updating: true, signedIn: true }).canPlay, false)
        assert.strictEqual(resolveLauncherButtonState({ verifying: true, signedIn: true }).label, '검사 중')
        assert.strictEqual(resolveLauncherButtonState({ verifying: true, signedIn: true }).canPlay, false)
        assert.strictEqual(resolveLauncherButtonState({ isInstalled: true, updateRequired: true, signedIn: true }).label, '업데이트')
        assert.strictEqual(resolveLauncherButtonState({ isInstalled: true, updateRequired: true, signedIn: true }).canPlay, false)
        assert.strictEqual(resolveLauncherButtonState({ blockingError: 'Hash mismatch', signedIn: true }).label, '복구 필요')
        assert.strictEqual(resolveLauncherButtonState({ blockingError: 'Hash mismatch', signedIn: true }).canPlay, false)
        assert.strictEqual(resolveLauncherButtonState({ gameRunning: true, signedIn: true }).label, '게임 실행 중')
        assert.strictEqual(resolveLauncherButtonState({ isInstalled: true, integrityVerified: true, signedIn: true }).label, '플레이')
        assert.strictEqual(resolveLauncherButtonState({ isInstalled: true, integrityVerified: true, signedIn: true }).canPlay, true)
    })

    // 4. Live Release Service + Fresh Sync + Repair + Incremental Update + Rollback + Saves Preservation
    await runTest('4. Fresh sync, repair, incremental 1-file update, rollback, and saves preservation', async () => {
        const testStorageDir = makeTempDir('yar-storage-')
        const clientRoot = makeTempDir('yar-client-')

        try {
            // Prepare isolated test storage with two immutable releases (1.0.0 & 1.0.1)
            const r1Files = path.join(testStorageDir, 'releases', '1.0.0', 'files')
            const r2Files = path.join(testStorageDir, 'releases', '1.0.1', 'files')
            fs.mkdirSync(path.join(r1Files, 'mods'), { recursive: true })
            fs.mkdirSync(path.join(r1Files, 'config'), { recursive: true })
            fs.mkdirSync(path.join(r2Files, 'mods'), { recursive: true })
            fs.mkdirSync(path.join(r2Files, 'config'), { recursive: true })
            fs.mkdirSync(path.join(testStorageDir, 'channels'), { recursive: true })

            fs.writeFileSync(path.join(r1Files, 'mods', 'core-1.0.0.jar'), 'MOD-BINARY-V1')
            fs.writeFileSync(path.join(r1Files, 'config', 'server-common.toml'), 'rate = 1\n')
            // Release 1.0.1 keeps core-1.0.0.jar identical, changes ONLY config/server-common.toml!
            fs.writeFileSync(path.join(r2Files, 'mods', 'core-1.0.0.jar'), 'MOD-BINARY-V1')
            fs.writeFileSync(path.join(r2Files, 'config', 'server-common.toml'), 'rate = 2\n')

            const { server } = createReleaseServer({
                config: {
                    host: '127.0.0.1',
                    port: 0,
                    storageDir: testStorageDir,
                    minecraftServer: { name: '야르포섭', host: 'yar.mcv.kr', port: 25565, pingCacheMs: 15000, pingTimeoutMs: 2500 },
                    defaults: { minecraft: '1.21.11', neoforge: '21.11.48', java: 21 }
                }
            })

            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
            const port = server.address().port
            const baseUrl = `http://127.0.0.1:${port}`

            const writeSignedRelease = async (ver, dir) => {
                const f1 = path.join(dir, 'mods', 'core-1.0.0.jar')
                const f2 = path.join(dir, 'config', 'server-common.toml')
                const h1 = await hashFileSha256(f1)
                const h2 = await hashFileSha256(f2)
                const manifest = signDocument({
                    schemaVersion: 1,
                    channel: 'stable',
                    release: ver,
                    minecraft: '1.21.11',
                    neoforge: '21.11.48',
                    java: 21,
                    files: [
                        { path: 'mods/core-1.0.0.jar', size: h1.size, sha256: h1.sha256, url: `${baseUrl}/files/${ver}/mods/core-1.0.0.jar`, class: 'required-mod' },
                        { path: 'config/server-common.toml', size: h2.size, sha256: h2.sha256, url: `${baseUrl}/files/${ver}/config/server-common.toml`, class: 'managed-config' }
                    ]
                }, privateKey)
                const mPath = path.join(testStorageDir, 'releases', ver, 'manifest.json')
                fs.writeFileSync(mPath, JSON.stringify(manifest, null, 2), 'utf8')
                const mh = await hashFileSha256(mPath)
                return { manifest, manifestSha256: mh.sha256 }
            }

            const setStablePointer = (ver, prev, manifestSha256) => {
                const ptr = signDocument({
                    schemaVersion: 1,
                    channel: 'stable',
                    release: ver,
                    previousRelease: prev,
                    manifestUrl: `${baseUrl}/releases/${ver}/manifest.json`,
                    manifestSha256,
                    minecraft: '1.21.11',
                    neoforge: '21.11.48',
                    java: 21
                }, privateKey)
                fs.writeFileSync(path.join(testStorageDir, 'channels', 'stable.json'), JSON.stringify(ptr, null, 2), 'utf8')
            }

            const rel1 = await writeSignedRelease('1.0.0', r1Files)
            const rel2 = await writeSignedRelease('1.0.1', r2Files)
            setStablePointer('1.0.0', null, rel1.manifestSha256)

            const paths = ensureRuntimeLayout(resolveRuntimePaths(clientRoot))
            const logger = new YarLogger(paths.launcherLogsDir)
            const sync = new SyncManager({ paths, logger, publicKeyPem: publicKey })

            // Fresh sync to 1.0.0
            const fetched1 = await sync.fetchVerifiedRelease(baseUrl)
            const res1 = await sync.syncWithManifest(fetched1.manifest)
            assert.strictEqual(res1.downloadedCount, 2)
            assert.strictEqual(fs.readFileSync(path.join(paths.configDir, 'server-common.toml'), 'utf8'), 'rate = 1\n')

            // Create player save world that MUST NEVER be overwritten
            const saveFile = path.join(paths.savesDir, 'YarWorld', 'level.dat')
            fs.mkdirSync(path.dirname(saveFile), { recursive: true })
            fs.writeFileSync(saveFile, 'PRECIOUS-PLAYER-SAVE-DATA')

            // Corrupt 1 mod, delete 1 config, drop 1 unauthorized jar -> Repair!
            fs.writeFileSync(path.join(paths.modsDir, 'core-1.0.0.jar'), 'CORRUPTED!')
            fs.unlinkSync(path.join(paths.configDir, 'server-common.toml'))
            fs.writeFileSync(path.join(paths.modsDir, 'cheat-unauthorized.jar'), 'BAD')

            const repairRes = await sync.syncWithManifest(fetched1.manifest)
            assert.strictEqual(repairRes.downloadedCount, 2)
            assert.strictEqual(repairRes.removedObsoleteCount, 1)
            assert.strictEqual(fs.existsSync(path.join(paths.modsDir, 'cheat-unauthorized.jar')), false)
            assert.strictEqual(fs.readFileSync(path.join(paths.modsDir, 'core-1.0.0.jar'), 'utf8'), 'MOD-BINARY-V1')
            assert.strictEqual(fs.readFileSync(saveFile, 'utf8'), 'PRECIOUS-PLAYER-SAVE-DATA')

            // Promote 1.0.1 (only 1 file changed) -> Incremental update!
            setStablePointer('1.0.1', '1.0.0', rel2.manifestSha256)
            const fetched2 = await sync.fetchVerifiedRelease(baseUrl)
            const updRes = await sync.syncWithManifest(fetched2.manifest)
            assert.strictEqual(updRes.downloadedCount, 1, 'Incremental update must only download the 1 changed file')
            assert.deepStrictEqual(updRes.downloadedFiles, ['config/server-common.toml'])
            assert.strictEqual(fs.readFileSync(path.join(paths.configDir, 'server-common.toml'), 'utf8'), 'rate = 2\n')
            assert.strictEqual(fs.readFileSync(saveFile, 'utf8'), 'PRECIOUS-PLAYER-SAVE-DATA')

            // Rollback 1.0.1 -> 1.0.0
            setStablePointer('1.0.0', '1.0.1', rel1.manifestSha256)
            const fetchedRb = await sync.fetchVerifiedRelease(baseUrl)
            const rbRes = await sync.syncWithManifest(fetchedRb.manifest)
            assert.strictEqual(rbRes.downloadedCount, 1)
            assert.strictEqual(fs.readFileSync(path.join(paths.configDir, 'server-common.toml'), 'utf8'), 'rate = 1\n')
            assert.strictEqual(fs.readFileSync(saveFile, 'utf8'), 'PRECIOUS-PLAYER-SAVE-DATA')

            // Offline handling: close server -> must fail explicitly without corrupting local files
            await new Promise((r) => server.close(r))
            let offlineCaught = false
            try {
                await sync.fetchVerifiedRelease(baseUrl)
            } catch {
                offlineCaught = true
            }
            assert.strictEqual(offlineCaught, true)
            assert.strictEqual(fs.readFileSync(path.join(paths.modsDir, 'core-1.0.0.jar'), 'utf8'), 'MOD-BINARY-V1')
        } finally {
            fs.rmSync(testStorageDir, { recursive: true, force: true })
            fs.rmSync(clientRoot, { recursive: true, force: true })
        }
    })

    // 5. Verify real production release 1.0.0 built from inclusionmodpack (18 mods + 24 configs)
    await runTest('5. Production release 1.0.0 (18 inclusionmodpack mods + 24 client configs) manifest integrity', async () => {
        const mPath = path.join(ROOT, 'release-service', 'storage', 'releases', '1.0.0', 'manifest.json')
        assert.strictEqual(fs.existsSync(mPath), true, 'releases/1.0.0/manifest.json must exist')
        const manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'))
        assert.strictEqual(verifyDocument(manifest, publicKey).valid, true)
        assert.strictEqual(manifest.minecraft, '1.21.11')
        assert.strictEqual(manifest.neoforge, '21.11.48')
        assert.strictEqual(manifest.java, 21)
        assert.strictEqual(manifest.server.host, 'yar.mcv.kr')
        const modFiles = manifest.files.filter((f) => f.class === 'required-mod')
        assert.strictEqual(modFiles.length, 18, 'Must contain all 18 inclusionmodpack client mods')
        // Ensure no server-only files leaked
        for (const f of manifest.files) {
            assert.strictEqual(/lithium|server\.toml/i.test(f.path), false, `Server-only file leaked: ${f.path}`)
        }
    })

    // 6. Diagnostic bundle export & strict credential scrubbing
    await runTest('6. Diagnostic bundle export & credential scrubbing (zero tokens/passwords)', async () => {
        const tmp = makeTempDir('yar-diag-')
        try {
            const paths = ensureRuntimeLayout(resolveRuntimePaths(tmp))
            const logger = new YarLogger(paths.launcherLogsDir)
            logger.info('AuthTest', 'Token test --accessToken eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdef1234567890')
            fs.writeFileSync(
                path.join(paths.gameLogsDir, 'latest.log'),
                '[main/INFO] Launched with --accessToken SUPER_SECRET_MC_TOKEN and "refresh_token":"SECRET_REFRESH"\n'
            )
            fs.mkdirSync(paths.crashReportsDir, { recursive: true })
            fs.writeFileSync(path.join(paths.crashReportsDir, 'crash-2026-12-31.txt'), 'Simulated crash report\n')

            const zipPath = path.join(tmp, 'diag.zip')
            const out = exportDiagnosticBundle({
                destZipPath: zipPath,
                paths,
                installedState: { release: '1.0.0', minecraft: '1.21.11', neoforge: '21.11.48', java: 21 },
                javaInfo: { rawVersion: '21.0.13.1', major: 21, is64Bit: true },
                launcherVersion: '1.0.0'
            })

            assert.strictEqual(fs.existsSync(zipPath), true)
            assert.strictEqual(out.includedFiles.includes('diagnostic-summary.json'), true)
            assert.strictEqual(out.includedFiles.includes('logs/launcher.log'), true)
            assert.strictEqual(out.includedFiles.includes('logs/latest.log'), true)

            const zip = new AdmZip(zipPath)
            const allText = zip.getEntries().map((e) => e.getData().toString('utf8')).join('\n')
            assert.strictEqual(allText.includes('SUPER_SECRET_MC_TOKEN'), false, 'MC access token leaked in bundle!')
            assert.strictEqual(allText.includes('SECRET_REFRESH'), false, 'Refresh token leaked in bundle!')
            assert.strictEqual(allText.includes('eyJhbGciOiJIUzI1NiJ9'), false, 'JWT leaked in bundle!')
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true })
        }
    })

    // 7. Real NeoForge 21.11.48 Compatibility Gate (Official Installer + Launch Spec in Isolated Instance)
    await runTest('7. NeoForge 21.11.48 Compatibility Gate (official installer + isolated launch spec)', async () => {
        const tmp = makeTempDir('yar-nf-gate-')
        try {
            const paths = ensureRuntimeLayout(resolveRuntimePaths(tmp))
            const logger = new YarLogger(paths.launcherLogsDir)
            const javaInfo = await detectJavaRuntime(paths.runtimeDir, 21, 'auto')
            assert.ok(javaInfo && javaInfo.major === 21 && javaInfo.is64Bit, 'Java 21 64-bit must be detected')

            const adapter = new NeoForgeAdapter({ paths, logger })
            await adapter.prepareRuntime({
                mcVersion: '1.21.11',
                neoforgeVersion: '21.11.48',
                javaCliPath: javaInfo.cliPath,
                skipAssets: true,
                server: { name: '야르포섭', host: 'yar.mcv.kr', port: 25565 }
            })

            assert.strictEqual(adapter.isRuntimeInstalled('1.21.11', '21.11.48'), true)
            assert.strictEqual(fs.existsSync(paths.serversDatPath), true, 'servers.dat must be pre-populated')
            assert.strictEqual(fs.existsSync(paths.optionsTxtPath), true, 'options.txt must be pre-populated')
            assert.ok(fs.readFileSync(paths.optionsTxtPath, 'utf8').includes('lang:ko_kr'), 'First-time options.txt must default to Korean (ko_kr)')

            // Verify existing options.txt is NEVER overwritten
            fs.writeFileSync(paths.optionsTxtPath, 'lang:ko_kr\nfov:0.5\n', 'utf8')
            const { ensureDefaultOptionsTxt } = require('../launcher/app/assets/js/yarposeop/neoforge-adapter')
            assert.strictEqual(ensureDefaultOptionsTxt(paths.optionsTxtPath), false)
            assert.strictEqual(fs.readFileSync(paths.optionsTxtPath, 'utf8'), 'lang:ko_kr\nfov:0.5\n')

            const spec = adapter.buildLaunchSpec({
                mcVersion: '1.21.11',
                neoforgeVersion: '21.11.48',
                account: { displayName: 'TestPlayer', uuid: '00000000000000000000000000000001', accessToken: 'dummy' },
                memory: { minMB: 2048, maxMB: 4096 },
                windowConfig: { width: 1280, height: 720, fullscreen: false },
                launcherVersion: '1.0.0'
            })

            assert.strictEqual(spec.mainClass, 'net.neoforged.fml.startup.Client')
            assert.ok(spec.classpathCount >= 40, `Expected >=40 classpath libraries, got ${spec.classpathCount}`)
            assert.ok(spec.args.includes('--fml.neoForgeVersion'))
            assert.ok(spec.args.includes('21.11.48'))
            assert.ok(spec.args.includes('--fml.mcVersion'))
            assert.ok(spec.args.includes('1.21.11'))
            assert.ok(spec.args.some((a) => a.startsWith('-DlibraryDirectory=')))
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true })
        }
    })

    // 8. Live Server List Ping check to yar.mcv.kr:25565 (non-fatal if server currently stopped)
    await runTest('8. Minecraft Server List Ping against yar.mcv.kr:25565', async () => {
        const res = await pingMinecraftServer('yar.mcv.kr', 25565, 3500)
        assert.strictEqual(typeof res.online, 'boolean')
        console.log(`     -> yar.mcv.kr:25565 online=${res.online}${res.online ? ` (${res.playersOnline}/${res.playersMax}, ${res.latencyMs}ms)` : ` (${res.error || 'offline'})`}`)
    })

    // 9. Production vs Debug instance & channel isolation
    await runTest('9. Production (yarposeop/stable) vs Debug (yarposeop-debug/debug) strict isolation', async () => {
        const { YarConfigManager } = require('../launcher/app/assets/js/yarposeop/config')
        const tmp = makeTempDir('yar-profiles-')
        try {
            const cfg = new YarConfigManager(tmp)
            assert.strictEqual(cfg.getActiveProfile().id, 'prod')
            assert.strictEqual(cfg.paths.instanceId, 'yarposeop')
            assert.strictEqual(cfg.paths.channel, 'stable')
            assert.strictEqual(cfg.getProfileServer('prod').host, 'yar.mcv.kr')

            // Seed a prod mod & save
            fs.writeFileSync(path.join(cfg.paths.modsDir, 'prod-mod.jar'), 'PROD-MOD')
            fs.mkdirSync(path.join(cfg.paths.savesDir, 'ProdWorld'), { recursive: true })
            fs.writeFileSync(path.join(cfg.paths.savesDir, 'ProdWorld', 'level.dat'), 'PROD-SAVE')
            cfg.setInstalledState({ release: '1.0.1', minecraft: '1.21.11', neoforge: '21.11.48', java: 21 }, 'prod')

            // Switch to debug instance
            const switched = cfg.setSelectedProfile('debug')
            assert.strictEqual(switched.profile.id, 'debug')
            assert.strictEqual(switched.paths.instanceId, 'yarposeop-debug')
            assert.strictEqual(switched.paths.channel, 'debug')
            assert.strictEqual(cfg.getProfileServer('debug').host, 'localhost')
            assert.strictEqual(cfg.getInstalledState('debug'), null)
            assert.strictEqual(cfg.getInstalledState('prod').release, '1.0.1')

            // Put debug mod & reset debug instance -> MUST NOT affect prod mod or prod save!
            fs.writeFileSync(path.join(switched.paths.modsDir, 'debug-only.jar'), 'DEBUG-MOD')
            const dbgSync = new SyncManager({ paths: switched.paths })
            dbgSync.resetInstance({ preserveSaves: true })
            assert.strictEqual(fs.existsSync(path.join(switched.paths.modsDir, 'debug-only.jar')), false)

            const prodPaths = resolveRuntimePaths(tmp, 'prod')
            assert.strictEqual(fs.readFileSync(path.join(prodPaths.modsDir, 'prod-mod.jar'), 'utf8'), 'PROD-MOD')
            assert.strictEqual(fs.readFileSync(path.join(prodPaths.savesDir, 'ProdWorld', 'level.dat'), 'utf8'), 'PROD-SAVE')
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true })
        }
    })

    // 10. Bundled client resource pack integrity, SyncManager download, and options.txt auto-enable
    await runTest('10. Bundled resource pack sync & options.txt auto-enable (preserving player settings)', async () => {
        const bundledPackPath = path.join(ROOT, 'release-service', 'resourcepacks', 'Fancy-GUI-Overhaul-Dark.zip')
        assert.strictEqual(fs.existsSync(bundledPackPath), true, 'Fancy-GUI-Overhaul-Dark.zip must be bundled in release-service/resourcepacks/')

        const packZip = new AdmZip(bundledPackPath)
        const mcmeta = JSON.parse(packZip.readAsText('pack.mcmeta'))
        assert.ok(mcmeta.pack && mcmeta.pack.min_format >= 65 && mcmeta.pack.max_format >= 75, 'pack.mcmeta must be natively compatible with MC 1.21.11 (resource format 75)')

        const testStorageDir = makeTempDir('yar-rp-storage-')
        const clientRoot = makeTempDir('yar-rp-client-')
        try {
            const rFiles = path.join(testStorageDir, 'releases', '1.0.2', 'files')
            fs.mkdirSync(path.join(rFiles, 'resourcepacks'), { recursive: true })
            fs.mkdirSync(path.join(testStorageDir, 'channels'), { recursive: true })
            const rpDest = path.join(rFiles, 'resourcepacks', 'Fancy-GUI-Overhaul-Dark.zip')
            fs.copyFileSync(bundledPackPath, rpDest)

            const { server } = createReleaseServer({
                config: {
                    host: '127.0.0.1',
                    port: 0,
                    storageDir: testStorageDir,
                    minecraftServer: { name: '야르포섭', host: 'yar.mcv.kr', port: 25565, pingCacheMs: 15000, pingTimeoutMs: 2500 },
                    defaults: { minecraft: '1.21.11', neoforge: '21.11.48', java: 21 }
                }
            })
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
            const baseUrl = `http://127.0.0.1:${server.address().port}`

            const h = await hashFileSha256(rpDest)
            const manifest = signDocument({
                schemaVersion: 1,
                channel: 'stable',
                release: '1.0.2',
                minecraft: '1.21.11',
                neoforge: '21.11.48',
                java: 21,
                managedDirectories: ['mods', 'config', 'resourcepacks'],
                files: [
                    {
                        path: 'resourcepacks/Fancy-GUI-Overhaul-Dark.zip',
                        size: h.size,
                        sha256: h.sha256,
                        url: `${baseUrl}/files/1.0.2/resourcepacks/Fancy-GUI-Overhaul-Dark.zip`,
                        class: 'optional-client',
                        type: 'resourcepack',
                        autoEnable: true,
                        required: true
                    }
                ]
            }, privateKey)
            const mPath = path.join(testStorageDir, 'releases', '1.0.2', 'manifest.json')
            fs.writeFileSync(mPath, JSON.stringify(manifest, null, 2), 'utf8')
            const mh = await hashFileSha256(mPath)
            const ptr = signDocument({
                schemaVersion: 1,
                channel: 'stable',
                release: '1.0.2',
                previousRelease: '1.0.1',
                manifestUrl: `${baseUrl}/releases/1.0.2/manifest.json`,
                manifestSha256: mh.sha256,
                minecraft: '1.21.11',
                neoforge: '21.11.48',
                java: 21
            }, privateKey)
            fs.writeFileSync(path.join(testStorageDir, 'channels', 'stable.json'), JSON.stringify(ptr, null, 2), 'utf8')

            const paths = ensureRuntimeLayout(resolveRuntimePaths(clientRoot))
            // Seed an existing options.txt with player settings, empty resourcePacks, and an incompatible entry
            fs.writeFileSync(
                paths.optionsTxtPath,
                'lang:ko_kr\nfov:0.75\nresourcePacks:[]\nincompatibleResourcePacks:["file/Fancy-GUI-Overhaul-Dark.zip"]\n',
                'utf8'
            )

            const logger = new YarLogger(paths.launcherLogsDir)
            const sync = new SyncManager({ paths, logger, publicKeyPem: publicKey })
            const fetched = await sync.fetchVerifiedRelease(baseUrl)
            const res = await sync.syncWithManifest(fetched.manifest)

            assert.strictEqual(res.downloadedCount, 1)
            assert.deepStrictEqual(res.enabledResourcePacks, ['Fancy-GUI-Overhaul-Dark.zip'])
            assert.strictEqual(fs.existsSync(path.join(paths.resourcepacksDir, 'Fancy-GUI-Overhaul-Dark.zip')), true)

            const updatedOpts = fs.readFileSync(paths.optionsTxtPath, 'utf8')
            assert.ok(updatedOpts.includes('fov:0.75'), 'Existing player options must be preserved')
            assert.ok(
                updatedOpts.includes('resourcePacks:["vanilla","mod_resources","file/Fancy-GUI-Overhaul-Dark.zip"]'),
                `Expected bundled resource pack enabled in options.txt, got:\n${updatedOpts}`
            )
            assert.ok(
                updatedOpts.includes('incompatibleResourcePacks:[]'),
                'Managed resource pack must be cleared from incompatibleResourcePacks'
            )

            // Verify idempotency & preserving a player's custom extra resource pack
            fs.writeFileSync(
                paths.optionsTxtPath,
                'lang:ko_kr\nresourcePacks:["vanilla","mod_resources","file/CustomPack.zip"]\n',
                'utf8'
            )
            const r2 = ensureResourcePacksEnabled(paths.optionsTxtPath, ['Fancy-GUI-Overhaul-Dark.zip'])
            assert.strictEqual(r2.changed, true)
            assert.ok(
                fs.readFileSync(paths.optionsTxtPath, 'utf8').includes(
                    'resourcePacks:["vanilla","mod_resources","file/CustomPack.zip","file/Fancy-GUI-Overhaul-Dark.zip"]'
                )
            )
            const r3 = ensureResourcePacksEnabled(paths.optionsTxtPath, ['Fancy-GUI-Overhaul-Dark.zip'])
            assert.strictEqual(r3.changed, false, 'Re-enabling an already-enabled pack must be a no-op')

            // Verify onlyIfEmpty respects an existing non-empty list
            fs.writeFileSync(
                paths.optionsTxtPath,
                'lang:ko_kr\nresourcePacks:["vanilla","mod_resources"]\n',
                'utf8'
            )
            const r4 = ensureResourcePacksEnabled(paths.optionsTxtPath, ['Fancy-GUI-Overhaul-Dark.zip'], { onlyIfEmpty: true })
            assert.strictEqual(r4.changed, false, 'onlyIfEmpty must not override explicit non-empty resourcePacks')

            await new Promise((r) => server.close(r))
        } finally {
            fs.rmSync(testStorageDir, { recursive: true, force: true })
            fs.rmSync(clientRoot, { recursive: true, force: true })
        }
    })

    console.log('\n=== ALL INTEGRATION TESTS PASSED ===')
}

main().catch((err) => {
    console.error('\nTest suite failed:', err.message)
    process.exit(1)
})
