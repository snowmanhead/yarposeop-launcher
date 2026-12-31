'use strict'

const { execFile } = require('child_process')
const fs = require('fs')
const http = require('http')
const https = require('https')
const path = require('path')
const AdmZip = require('adm-zip')

function execFileAsync(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { windowsHide: true, timeout: 15000, ...opts }, (err, stdout, stderr) => {
            if (err) return reject(err)
            resolve({ stdout, stderr })
        })
    })
}

function parseJavaVersionOutput(output) {
    const text = String(output || '')
    const match = /version\s+"([^"]+)"/i.exec(text)
    if (!match) return null
    const rawVersion = match[1]
    const parts = rawVersion.split(/[._+-]/)
    let major = parseInt(parts[0], 10)
    if (major === 1 && parts.length > 1) {
        major = parseInt(parts[1], 10)
    }
    const is64Bit = /64-Bit|amd64|x86_64|aarch64/i.test(text)
    return {
        rawVersion,
        major: Number.isFinite(major) ? major : null,
        is64Bit
    }
}

async function inspectJavaExecutable(execPath) {
    if (!execPath || !fs.existsSync(execPath)) return null
    try {
        // java -version prints to stderr; convert javaw.exe -> java.exe for inspection
        const probePath = execPath.toLowerCase().endsWith('javaw.exe')
            ? execPath.slice(0, -9) + 'java.exe'
            : execPath
        const actualProbe = fs.existsSync(probePath) ? probePath : execPath
        const { stdout, stderr } = await execFileAsync(actualProbe, ['-version'])
        const parsed = parseJavaVersionOutput(`${stdout}\n${stderr}`)
        if (!parsed || !parsed.major) return null
        return {
            path: execPath,
            cliPath: actualProbe,
            ...parsed
        }
    } catch {
        return null
    }
}

function collectCandidateJavaPaths(runtimeDir, requiredMajor, configuredPath) {
    const candidates = []
    const isWin = process.platform === 'win32'
    const exeName = isWin ? 'javaw.exe' : 'java'
    const cliName = isWin ? 'java.exe' : 'java'

    const pushIfExists = (p) => {
        if (p && fs.existsSync(p) && !candidates.includes(p)) {
            candidates.push(p)
        }
    }

    if (configuredPath && configuredPath !== 'auto') {
        pushIfExists(configuredPath)
    }

    // 1. Launcher-managed runtime directory (YarposeopLauncher/launcher/runtime/java-<major>)
    const managedBase = path.join(runtimeDir, `java-${requiredMajor}`)
    if (fs.existsSync(managedBase)) {
        pushIfExists(path.join(managedBase, 'bin', exeName))
        pushIfExists(path.join(managedBase, 'bin', cliName))
        for (const entry of fs.readdirSync(managedBase, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                pushIfExists(path.join(managedBase, entry.name, 'bin', exeName))
                pushIfExists(path.join(managedBase, entry.name, 'bin', cliName))
            }
        }
    }

    // 2. JAVA_HOME
    if (process.env.JAVA_HOME) {
        pushIfExists(path.join(process.env.JAVA_HOME, 'bin', exeName))
        pushIfExists(path.join(process.env.JAVA_HOME, 'bin', cliName))
    }

    // 3. Common Windows JDK/JRE vendor paths
    if (isWin) {
        const roots = [
            'C:\\Program Files\\Eclipse Adoptium',
            'C:\\Program Files\\Microsoft',
            'C:\\Program Files\\Java',
            'C:\\Program Files\\Zulu',
            'C:\\Program Files\\BellSoft',
            'C:\\Program Files\\Amazon Corretto'
        ]
        for (const root of roots) {
            if (!fs.existsSync(root)) continue
            try {
                for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
                    if (entry.isDirectory()) {
                        pushIfExists(path.join(root, entry.name, 'bin', exeName))
                    }
                }
            } catch {
                // ignore unreadable directories
            }
        }
    }

    // 4. PATH lookup
    const pathEnv = (process.env.PATH || '').split(path.delimiter)
    for (const dir of pathEnv) {
        if (!dir) continue
        pushIfExists(path.join(dir, exeName))
        pushIfExists(path.join(dir, cliName))
    }

    return candidates
}

function downloadBinaryWithRedirects(urlStr, destPath, onProgress, redirects = 0) {
    return new Promise((resolve, reject) => {
        if (redirects > 8) {
            return reject(new Error('Too many redirects while downloading Java runtime.'))
        }
        const parsed = new URL(urlStr)
        const client = parsed.protocol === 'https:' ? https : http
        const req = client.get(parsed, { headers: { 'User-Agent': 'YarposeopLauncher/1.0' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume()
                const nextUrl = new URL(res.headers.location, parsed).toString()
                return resolve(downloadBinaryWithRedirects(nextUrl, destPath, onProgress, redirects + 1))
            }
            if (res.statusCode !== 200) {
                res.resume()
                return reject(new Error(`Java runtime download failed (HTTP ${res.statusCode})`))
            }
            const total = Number(res.headers['content-length'] || 0)
            let downloaded = 0
            fs.mkdirSync(path.dirname(destPath), { recursive: true })
            const fileStream = fs.createWriteStream(destPath)
            res.on('data', (chunk) => {
                downloaded += chunk.length
                if (onProgress) onProgress({ downloaded, total })
            })
            res.pipe(fileStream)
            fileStream.on('finish', () => fileStream.close(() => resolve(destPath)))
            fileStream.on('error', (err) => {
                try { fs.unlinkSync(destPath) } catch {}
                reject(err)
            })
        })
        req.on('error', reject)
        req.setTimeout(60000, () => req.destroy(new Error('Java runtime download timed out.')))
    })
}

async function detectJavaRuntime(runtimeDir, requiredMajor = 21, configuredPath = 'auto') {
    const candidates = collectCandidateJavaPaths(runtimeDir, requiredMajor, configuredPath)
    for (const candidate of candidates) {
        const info = await inspectJavaExecutable(candidate)
        if (info && info.major === Number(requiredMajor) && info.is64Bit) {
            return info
        }
    }
    return null
}

/**
 * Automatically install Eclipse Temurin JRE <requiredMajor> x64 into YarposeopLauncher/launcher/runtime/java-<major>/.
 */
async function installManagedJavaRuntime(paths, requiredMajor = 21, onProgress, logger) {
    if (process.platform !== 'win32') {
        throw new Error(`자동 Java 설치는 Windows x64를 기본 지원합니다. Java ${requiredMajor} 64-bit를 설치 후 설정에서 경로를 지정해 주세요.`)
    }
    const apiUrl = `https://api.adoptium.net/v3/binary/latest/${requiredMajor}/ga/windows/x64/jre/hotspot/normal/eclipse`
    const tmpZip = path.join(paths.cacheTmpDir, `temurin-${requiredMajor}-x64.zip`)
    const targetDir = path.join(paths.runtimeDir, `java-${requiredMajor}`)

    if (logger) logger.info('JavaManager', `Downloading Adoptium Temurin ${requiredMajor} JRE x64...`)
    if (onProgress) onProgress({ stage: 'java', message: `Java ${requiredMajor} 런타임 다운로드 중...`, percent: 0 })

    await downloadBinaryWithRedirects(apiUrl, tmpZip, ({ downloaded, total }) => {
        const pct = total > 0 ? Math.round((downloaded / total) * 100) : 0
        if (onProgress) {
            onProgress({
                stage: 'java',
                message: `Java ${requiredMajor} 런타임 다운로드 중 (${pct}%)`,
                percent: pct
            })
        }
    })

    if (onProgress) onProgress({ stage: 'java', message: `Java ${requiredMajor} 압축 해제 중...`, percent: 95 })
    if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true })
    }
    fs.mkdirSync(targetDir, { recursive: true })
    const zip = new AdmZip(tmpZip)
    zip.extractAllTo(targetDir, true)
    try { fs.unlinkSync(tmpZip) } catch {}

    const detected = await detectJavaRuntime(paths.runtimeDir, requiredMajor, 'auto')
    if (!detected) {
        throw new Error(`Java ${requiredMajor} 자동 설치 후 실행 파일을 확인할 수 없습니다.`)
    }
    if (logger) logger.info('JavaManager', `Installed managed Java ${detected.rawVersion} at ${detected.path}`)
    return detected
}

/**
 * Ensure the exact pinned 64-bit Java major runtime is available (detect first, auto-install if absent).
 */
async function ensureJavaRuntime(paths, requiredMajor = 21, configuredPath = 'auto', onProgress, logger) {
    const existing = await detectJavaRuntime(paths.runtimeDir, requiredMajor, configuredPath)
    if (existing) {
        if (logger) logger.info('JavaManager', `Using Java ${existing.rawVersion} (64-bit) at ${existing.path}`)
        return existing
    }
    return installManagedJavaRuntime(paths, requiredMajor, onProgress, logger)
}

module.exports = {
    parseJavaVersionOutput,
    inspectJavaExecutable,
    detectJavaRuntime,
    installManagedJavaRuntime,
    ensureJavaRuntime
}
