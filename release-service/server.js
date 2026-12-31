'use strict'

const http = require('http')
const https = require('https')
const fs = require('fs')
const path = require('path')
const { pingMinecraftServer } = require('../shared/mc-ping')

function loadConfig(customConfigPath) {
    const cfgPath = customConfigPath || process.env.YAR_SERVICE_CONFIG || path.join(__dirname, 'config.json')
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    const baseDir = path.dirname(cfgPath)
    return {
        ...raw,
        port: Number(process.env.PORT || raw.port || 8787),
        host: process.env.HOST || raw.host || '0.0.0.0',
        publicBaseUrl: (process.env.PUBLIC_BASE_URL || raw.publicBaseUrl || `http://127.0.0.1:${raw.port || 8787}`).replace(/\/+$/, ''),
        storageDir: path.resolve(baseDir, process.env.STORAGE_DIR || raw.storageDir || './storage')
    }
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
    const payload = Buffer.from(JSON.stringify(body, null, 2), 'utf8')
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': payload.length,
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff',
        ...extraHeaders
    })
    res.end(payload)
}

function readJsonSafe(filePath, fallback) {
    try {
        if (fs.existsSync(filePath)) {
            return JSON.parse(fs.readFileSync(filePath, 'utf8'))
        }
    } catch (err) {
        console.error(`[ReleaseService] Failed to read JSON ${filePath}:`, err.message)
    }
    return fallback
}

function getContentType(filePath) {
    const ext = path.extname(filePath).toLowerCase()
    switch (ext) {
        case '.json': return 'application/json; charset=utf-8'
        case '.jar': return 'application/java-archive'
        case '.zip': return 'application/zip'
        case '.toml':
        case '.txt':
        case '.properties':
        case '.json5': return 'text/plain; charset=utf-8'
        case '.png': return 'image/png'
        case '.jpg':
        case '.jpeg': return 'image/jpeg'
        default: return 'application/octet-stream'
    }
}

function serveFileWithRange(req, res, filePath, cacheControl) {
    if (!fs.existsSync(filePath)) {
        sendJson(res, 404, { error: 'Not found' })
        return
    }
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) {
        sendJson(res, 403, { error: 'Forbidden' })
        return
    }

    const totalSize = stat.size
    const contentType = getContentType(filePath)
    const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`

    const baseHeaders = {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'ETag': etag,
        'Cache-Control': cacheControl,
        'Access-Control-Allow-Origin': '*',
        'X-Content-Type-Options': 'nosniff'
    }

    if (req.method === 'HEAD') {
        res.writeHead(200, { ...baseHeaders, 'Content-Length': totalSize })
        res.end()
        return
    }

    const range = req.headers.range
    if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range)
        if (!match) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` })
            res.end()
            return
        }
        const start = match[1] ? parseInt(match[1], 10) : 0
        const end = match[2] ? parseInt(match[2], 10) : totalSize - 1
        if (start >= totalSize || end >= totalSize || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` })
            res.end()
            return
        }
        res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Content-Length': end - start + 1
        })
        fs.createReadStream(filePath, { start, end }).pipe(res)
        return
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': totalSize })
    fs.createReadStream(filePath).pipe(res)
}

function createReleaseServer(options = {}) {
    const config = options.config || loadConfig(options.configPath)
    const storageDir = config.storageDir

    let cachedPing = { timestamp: 0, data: null }

    async function getServerStatus() {
        const now = Date.now()
        const cacheMs = config.minecraftServer?.pingCacheMs ?? 15000
        if (!cachedPing.data || (now - cachedPing.timestamp) > cacheMs) {
            const mcHost = config.minecraftServer?.host || 'yar.mcv.kr'
            const mcPort = config.minecraftServer?.port || 25565
            const timeoutMs = config.minecraftServer?.pingTimeoutMs ?? 4500
            cachedPing = {
                timestamp: now,
                data: await pingMinecraftServer(mcHost, mcPort, timeoutMs)
            }
        }

        const maintenance = readJsonSafe(path.join(storageDir, 'maintenance.json'), {
            active: false,
            title: '',
            message: '',
            updatedAt: null
        })

        const stablePointer = readJsonSafe(path.join(storageDir, 'channels', 'stable.json'), null)
        let activeManifest = null
        if (stablePointer?.release) {
            activeManifest = readJsonSafe(
                path.join(storageDir, 'releases', stablePointer.release, 'manifest.json'),
                null
            )
        }

        return {
            serverName: config.minecraftServer?.name || '야르포섭',
            address: config.minecraftServer?.host || 'yar.mcv.kr',
            port: config.minecraftServer?.port || 25565,
            online: Boolean(cachedPing.data?.online),
            latencyMs: cachedPing.data?.latencyMs ?? null,
            players: {
                online: cachedPing.data?.playersOnline ?? 0,
                max: cachedPing.data?.playersMax ?? 0,
                sample: cachedPing.data?.samplePlayers || []
            },
            motd: cachedPing.data?.motd || '',
            versions: {
                minecraft: activeManifest?.minecraft || config.defaults?.minecraft || '1.21.11',
                neoforge: activeManifest?.neoforge || config.defaults?.neoforge || '21.11.48',
                java: activeManifest?.java || config.defaults?.java || 21,
                modpack: stablePointer?.release || 'unreleased'
            },
            maintenance: {
                active: Boolean(maintenance.active),
                title: maintenance.title || '',
                message: maintenance.message || '',
                updatedAt: maintenance.updatedAt || null
            },
            checkedAt: new Date(cachedPing.timestamp).toISOString()
        }
    }

    function resolveUnder(rootDir, relPath) {
        const decoded = decodeURIComponent(relPath).replace(/^\/+/, '')
        const normalized = path.normalize(decoded)
        if (normalized.startsWith('..') || path.isAbsolute(normalized)) {
            return null
        }
        const full = path.resolve(rootDir, normalized)
        const rel = path.relative(path.resolve(rootDir), full)
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            return null
        }
        return full
    }

    const handler = async (req, res) => {
        try {
            if (req.method === 'OPTIONS') {
                res.writeHead(204, {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type, Range'
                })
                res.end()
                return
            }

            if (req.method !== 'GET' && req.method !== 'HEAD') {
                sendJson(res, 405, { error: 'Method not allowed' })
                return
            }

            const urlObj = new URL(req.url, 'http://localhost')
            const pathname = urlObj.pathname

            if (pathname === '/health') {
                sendJson(res, 200, { status: 'ok', service: 'yarposeop-release-service', time: new Date().toISOString() })
                return
            }

            // Channel pointer (both API route and static CDN mirror path)
            const channelMatch = /^\/(?:api\/v1\/channel|channels)\/([a-zA-Z0-9_-]+)\.json$/.exec(pathname)
            if (channelMatch) {
                const file = resolveUnder(path.join(storageDir, 'channels'), `${channelMatch[1]}.json`)
                if (!file) {
                    sendJson(res, 400, { error: 'Invalid channel name' })
                    return
                }
                serveFileWithRange(req, res, file, 'no-cache, max-age=0')
                return
            }

            // Release manifest (immutable)
            const manifestMatch = /^\/(?:api\/v1\/releases|releases)\/([a-zA-Z0-9._-]+)\/manifest\.json$/.exec(pathname)
            if (manifestMatch) {
                const file = resolveUnder(path.join(storageDir, 'releases'), path.join(manifestMatch[1], 'manifest.json'))
                if (!file) {
                    sendJson(res, 400, { error: 'Invalid release ID' })
                    return
                }
                serveFileWithRange(req, res, file, 'public, max-age=31536000, immutable')
                return
            }

            // Versioned client files: /files/<release>/<relPath> OR /releases/<release>/files/<relPath>
            const fileMatch = /^\/(?:files\/([a-zA-Z0-9._-]+)\/(.+)|releases\/([a-zA-Z0-9._-]+)\/files\/(.+))$/.exec(pathname)
            if (fileMatch) {
                const releaseId = fileMatch[1] || fileMatch[3]
                const artifactRel = fileMatch[2] || fileMatch[4]
                const releaseFilesDir = path.join(storageDir, 'releases', releaseId, 'files')
                const file = resolveUnder(releaseFilesDir, artifactRel)
                if (!file) {
                    sendJson(res, 400, { error: 'Invalid artifact path' })
                    return
                }
                serveFileWithRange(req, res, file, 'public, max-age=31536000, immutable')
                return
            }

            // News & announcements
            if (pathname === '/api/v1/news.json' || pathname === '/news.json') {
                const newsPath = path.join(storageDir, 'news.json')
                if (fs.existsSync(newsPath)) {
                    serveFileWithRange(req, res, newsPath, 'no-cache, max-age=60')
                } else {
                    sendJson(res, 200, { updatedAt: new Date().toISOString(), items: [], links: [] })
                }
                return
            }

            // Live server status + maintenance state
            if (pathname === '/api/v1/status.json' || pathname === '/status.json') {
                const status = await getServerStatus()
                sendJson(res, 200, status, { 'Cache-Control': 'no-cache, max-age=10' })
                return
            }

            sendJson(res, 404, { error: 'Endpoint not found' })
        } catch (err) {
            console.error('[ReleaseService] Request error:', err)
            sendJson(res, 500, { error: 'Internal server error' })
        }
    }

    let server
    if (config.tls?.enabled && config.tls.keyPath && config.tls.certPath) {
        const tlsOpts = {
            key: fs.readFileSync(config.tls.keyPath),
            cert: fs.readFileSync(config.tls.certPath)
        }
        server = https.createServer(tlsOpts, handler)
    } else {
        server = http.createServer(handler)
    }

    return { server, config }
}

if (require.main === module) {
    const { server, config } = createReleaseServer()
    server.listen(config.port, config.host, () => {
        const proto = config.tls?.enabled ? 'https' : 'http'
        console.log(`[Yarposeop Release Service] Listening on ${proto}://${config.host}:${config.port}`)
        console.log(`[Yarposeop Release Service] Storage: ${config.storageDir}`)
        console.log(`[Yarposeop Release Service] Minecraft target: ${config.minecraftServer.host}:${config.minecraftServer.port}`)
    })
}

module.exports = { createReleaseServer, loadConfig }
