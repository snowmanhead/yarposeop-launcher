'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { INSTANCE_ID, getProfileMeta } = require('./constants')

/**
 * Default isolated root outside the user's standard %APPDATA%\.minecraft directory (PDF p.5).
 */
function getDefaultDataRoot() {
    if (process.env.YAR_DATA_ROOT) {
        return path.resolve(process.env.YAR_DATA_ROOT)
    }
    if (process.platform === 'win32') {
        const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
        return path.join(localAppData, 'YarposeopLauncher')
    }
    if (process.platform === 'darwin') {
        return path.join(os.homedir(), 'Library', 'Application Support', 'YarposeopLauncher')
    }
    return path.join(os.homedir(), '.local', 'share', 'YarposeopLauncher')
}

/**
 * Guard against configuring the launcher inside standard .minecraft (PDF p.5 Instance Isolation).
 */
function assertNotStandardMinecraftDir(targetPath) {
    const resolved = path.resolve(targetPath).toLowerCase()
    const standardDirs = []
    if (process.env.APPDATA) {
        standardDirs.push(path.resolve(process.env.APPDATA, '.minecraft').toLowerCase())
    }
    standardDirs.push(path.resolve(os.homedir(), '.minecraft').toLowerCase())
    standardDirs.push(path.resolve(os.homedir(), 'Library', 'Application Support', 'minecraft').toLowerCase())

    for (const std of standardDirs) {
        if (resolved === std || resolved.startsWith(std + path.sep)) {
            throw new Error(
                '표준 .minecraft 폴더에는 설치할 수 없습니다. 다른 런처와의 충돌을 방지하기 위해 독립된 폴더를 사용해 주세요.'
            )
        }
    }
}

/**
 * Resolve the isolated runtime layout for a given profile ('prod' -> instances/yarposeop, 'debug' -> instances/yarposeop-debug).
 *
 * YarposeopLauncher/
 * ├─ launcher/               # shared settings, logs, managed Java 21 runtime
 * ├─ instances/
 * │  ├─ yarposeop/           # Production isolated instance (stable channel)
 * │  └─ yarposeop-debug/     # Debug isolated instance (debug channel)
 * └─ cache/                  # shared downloads, installers, per-channel metadata cache
 */
function resolveRuntimePaths(customRoot, profileId = 'prod') {
    const root = path.resolve(customRoot || getDefaultDataRoot())
    assertNotStandardMinecraftDir(root)

    const profile = getProfileMeta(profileId)
    const instanceId = profile?.instanceId || INSTANCE_ID
    const channel = profile?.channel || 'stable'

    const launcherDir = path.join(root, 'launcher')
    const instancesDir = path.join(root, 'instances')
    const instanceDir = path.join(instancesDir, instanceId)
    const cacheDir = path.join(root, 'cache')

    return {
        root,
        profileId: profile.id,
        channel,
        instanceId,
        launcherDir,
        settingsPath: path.join(launcherDir, 'settings.json'),
        launcherLogsDir: path.join(launcherDir, 'logs'),
        runtimeDir: path.join(launcherDir, 'runtime'),
        instancesDir,
        instanceDir,
        versionsDir: path.join(instanceDir, 'versions'),
        librariesDir: path.join(instanceDir, 'libraries'),
        assetsDir: path.join(instanceDir, 'assets'),
        modsDir: path.join(instanceDir, 'mods'),
        configDir: path.join(instanceDir, 'config'),
        resourcepacksDir: path.join(instanceDir, 'resourcepacks'),
        shaderpacksDir: path.join(instanceDir, 'shaderpacks'),
        savesDir: path.join(instanceDir, 'saves'),
        gameLogsDir: path.join(instanceDir, 'logs'),
        crashReportsDir: path.join(instanceDir, 'crash-reports'),
        optionsTxtPath: path.join(instanceDir, 'options.txt'),
        serversDatPath: path.join(instanceDir, 'servers.dat'),
        cacheDir,
        cacheTmpDir: path.join(cacheDir, 'tmp'),
        cacheInstallersDir: path.join(cacheDir, 'installers'),
        cacheManifestPath: path.join(cacheDir, `last-manifest-${channel}.json`),
        cachePointerPath: path.join(cacheDir, `last-pointer-${channel}.json`)
    }
}

function ensureRuntimeLayout(paths) {
    const dirs = [
        paths.root,
        paths.launcherDir,
        paths.launcherLogsDir,
        paths.runtimeDir,
        paths.instancesDir,
        paths.instanceDir,
        paths.versionsDir,
        paths.librariesDir,
        paths.assetsDir,
        paths.modsDir,
        paths.configDir,
        paths.resourcepacksDir,
        paths.shaderpacksDir,
        paths.savesDir,
        paths.gameLogsDir,
        paths.cacheDir,
        paths.cacheTmpDir,
        paths.cacheInstallersDir
    ]
    for (const dir of dirs) {
        fs.mkdirSync(dir, { recursive: true })
    }
    return paths
}

module.exports = {
    getDefaultDataRoot,
    assertNotStandardMinecraftDir,
    resolveRuntimePaths,
    ensureRuntimeLayout
}
