'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const AdmZip = require('adm-zip')
const { scrubSensitiveText } = require('./logger')

function findLatestCrashReport(crashDir) {
    if (!fs.existsSync(crashDir)) return null
    const files = fs.readdirSync(crashDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.txt'))
        .map((e) => {
            const full = path.join(crashDir, e.name)
            return { name: e.name, full, mtimeMs: fs.statSync(full).mtimeMs }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
    return files[0] || null
}

/**
 * Export user-controlled diagnostic bundle ZIP (PDF p.8 Diagnostic Bundle Contents).
 * Includes:
 * - Launcher logs (scrubbed)
 * - Latest game log (latest.log, scrubbed)
 * - Latest crash report if present (scrubbed)
 * - Client release ID, manifest version, MC version, NeoForge build, Java runtime details
 * - OS & basic hardware/runtime summary
 * Strictly EXCLUDES authentication tokens, passwords, and private account data.
 * NEVER uploads automatically.
 */
function exportDiagnosticBundle({ destZipPath, paths, installedState, javaInfo, launcherVersion = '1.0.0', errorSummary = null }) {
    const zip = new AdmZip()

    const modList = fs.existsSync(paths.modsDir)
        ? fs.readdirSync(paths.modsDir).filter((f) => f.endsWith('.jar')).sort()
        : []

    const summary = {
        exportedAt: new Date().toISOString(),
        launcherVersion,
        profileId: paths.profileId || 'prod',
        channel: paths.channel || 'stable',
        instanceId: paths.instanceId || 'yarposeop',
        clientRelease: installedState?.release || 'not-installed',
        manifestSha256: installedState?.manifestSha256 || null,
        minecraftVersion: installedState?.minecraft || null,
        neoforgeBuild: installedState?.neoforge || null,
        javaRuntime: javaInfo
            ? { version: javaInfo.rawVersion, major: javaInfo.major, is64Bit: javaInfo.is64Bit }
            : { version: 'not-detected' },
        system: {
            platform: process.platform,
            release: os.release(),
            arch: process.arch,
            cpuModel: os.cpus()?.[0]?.model || 'unknown',
            cpuCores: os.cpus()?.length || 0,
            totalMemoryMB: Math.round(os.totalmem() / (1024 * 1024)),
            freeMemoryMB: Math.round(os.freemem() / (1024 * 1024))
        },
        instancePath: paths.instanceDir,
        installedModsCount: modList.length,
        installedMods: modList,
        errorSummary: errorSummary ? scrubSensitiveText(errorSummary) : null
    }

    zip.addFile('diagnostic-summary.json', Buffer.from(JSON.stringify(summary, null, 2), 'utf8'))

    const includedFiles = ['diagnostic-summary.json']

    // Launcher log
    const launcherLogPath = path.join(paths.launcherLogsDir, 'launcher.log')
    if (fs.existsSync(launcherLogPath)) {
        const clean = scrubSensitiveText(fs.readFileSync(launcherLogPath, 'utf8'))
        zip.addFile('logs/launcher.log', Buffer.from(clean, 'utf8'))
        includedFiles.push('logs/launcher.log')
    }

    // Latest Minecraft game log
    const latestGameLog = path.join(paths.gameLogsDir, 'latest.log')
    if (fs.existsSync(latestGameLog)) {
        const clean = scrubSensitiveText(fs.readFileSync(latestGameLog, 'utf8'))
        zip.addFile('logs/latest.log', Buffer.from(clean, 'utf8'))
        includedFiles.push('logs/latest.log')
    }

    // Most recent crash report if present
    const latestCrash = findLatestCrashReport(paths.crashReportsDir)
    if (latestCrash) {
        const clean = scrubSensitiveText(fs.readFileSync(latestCrash.full, 'utf8'))
        zip.addFile(`crash-reports/${latestCrash.name}`, Buffer.from(clean, 'utf8'))
        includedFiles.push(`crash-reports/${latestCrash.name}`)
    }

    fs.mkdirSync(path.dirname(destZipPath), { recursive: true })
    zip.writeZip(destZipPath)

    return {
        destZipPath,
        includedFiles,
        summary
    }
}

module.exports = {
    exportDiagnosticBundle,
    findLatestCrashReport
}
