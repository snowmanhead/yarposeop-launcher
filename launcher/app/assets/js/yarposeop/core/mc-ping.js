'use strict'

const net = require('net')
const dns = require('dns').promises

/**
 * Encode a Minecraft protocol VarInt.
 */
function writeVarInt(value) {
    const bytes = []
    let v = value >>> 0
    while (true) {
        if ((v & ~0x7f) === 0) {
            bytes.push(v)
            return Buffer.from(bytes)
        }
        bytes.push((v & 0x7f) | 0x80)
        v >>>= 7
    }
}

/**
 * Read a VarInt from a buffer starting at offset.
 * Returns { value, bytesRead } or null if buffer is incomplete.
 */
function readVarInt(buf, offset = 0) {
    let numRead = 0
    let result = 0
    let read
    do {
        if (offset + numRead >= buf.length) return null
        read = buf[offset + numRead]
        const value = read & 0x7f
        result |= value << (7 * numRead)
        numRead++
        if (numRead > 5) {
            throw new Error('VarInt is too big')
        }
    } while ((read & 0x80) !== 0)
    return { value: result, bytesRead: numRead }
}

/**
 * Build a framed Minecraft packet (length-prefixed).
 */
function framePacket(packetId, payload) {
    const idBuf = writeVarInt(packetId)
    const body = payload ? Buffer.concat([idBuf, payload]) : idBuf
    return Buffer.concat([writeVarInt(body.length), body])
}

/**
 * Flatten Minecraft chat component MOTD into plain text.
 */
function flattenMotd(description) {
    if (!description) return ''
    if (typeof description === 'string') {
        return description.replace(/§[0-9a-fk-or]/gi, '').trim()
    }
    let out = description.text || ''
    if (Array.isArray(description.extra)) {
        out += description.extra.map(flattenMotd).join('')
    }
    return out.replace(/§[0-9a-fk-or]/gi, '').trim()
}

/**
 * Resolve optional Minecraft SRV record (_minecraft._tcp.<host>) before TCP ping.
 */
async function resolveMinecraftAddress(host, port = 25565) {
    if (port === 25565 && !net.isIP(host) && host !== 'localhost') {
        try {
            const records = await dns.resolveSrv(`_minecraft._tcp.${host}`)
            if (records && records.length > 0) {
                records.sort((a, b) => a.priority - b.priority || b.weight - a.weight)
                return { host: records[0].name, port: records[0].port }
            }
        } catch {
            // No SRV record; fall back to direct host:port
        }
    }
    return { host, port }
}

/**
 * Perform a Minecraft Server List Ping (SLP) over TCP.
 * Returns { online, latencyMs, playersOnline, playersMax, versionName, motd, samplePlayers, error? }.
 */
async function pingMinecraftServer(rawHost, rawPort = 25565, timeoutMs = 4500) {
    const target = await resolveMinecraftAddress(rawHost, rawPort)
    const startedAt = Date.now()

    return new Promise((resolve) => {
        const socket = new net.Socket()
        let settled = false
        let recvBuf = Buffer.alloc(0)

        const finish = (result) => {
            if (settled) return
            settled = true
            socket.destroy()
            resolve(result)
        }

        socket.setTimeout(timeoutMs)

        socket.on('timeout', () => {
            finish({
                online: false,
                host: rawHost,
                port: rawPort,
                error: '서버 응답 시간이 초과되었습니다.'
            })
        })

        socket.on('error', (err) => {
            finish({
                online: false,
                host: rawHost,
                port: rawPort,
                error: err.message
            })
        })

        socket.connect(target.port, target.host, () => {
            // Handshake packet (0x00): protocol 769 (1.21.x), server address, port, nextState=1 (Status)
            const hostBuf = Buffer.from(target.host, 'utf8')
            const portBuf = Buffer.alloc(2)
            portBuf.writeUInt16BE(target.port, 0)

            const handshakePayload = Buffer.concat([
                writeVarInt(769),
                writeVarInt(hostBuf.length),
                hostBuf,
                portBuf,
                writeVarInt(1)
            ])

            const handshake = framePacket(0x00, handshakePayload)
            const statusReq = framePacket(0x00, Buffer.alloc(0))
            socket.write(Buffer.concat([handshake, statusReq]))
        })

        socket.on('data', (chunk) => {
            recvBuf = Buffer.concat([recvBuf, chunk])
            try {
                const pktLen = readVarInt(recvBuf, 0)
                if (!pktLen) return
                const totalNeeded = pktLen.bytesRead + pktLen.value
                if (recvBuf.length < totalNeeded) return

                let offset = pktLen.bytesRead
                const pktId = readVarInt(recvBuf, offset)
                if (!pktId || pktId.value !== 0x00) {
                    finish({ online: false, host: rawHost, port: rawPort, error: '예상치 못한 서버 상태 패킷입니다.' })
                    return
                }
                offset += pktId.bytesRead

                const jsonLen = readVarInt(recvBuf, offset)
                if (!jsonLen) return
                offset += jsonLen.bytesRead

                const jsonStr = recvBuf.subarray(offset, offset + jsonLen.value).toString('utf8')
                const parsed = JSON.parse(jsonStr)
                const latencyMs = Date.now() - startedAt

                finish({
                    online: true,
                    host: rawHost,
                    port: rawPort,
                    latencyMs,
                    playersOnline: parsed.players?.online ?? 0,
                    playersMax: parsed.players?.max ?? 0,
                    samplePlayers: (parsed.players?.sample || []).map((p) => p.name),
                    versionName: parsed.version?.name || '',
                    protocol: parsed.version?.protocol ?? null,
                    motd: flattenMotd(parsed.description)
                })
            } catch (err) {
                finish({
                    online: false,
                    host: rawHost,
                    port: rawPort,
                    error: `상태 파싱 실패: ${err.message}`
                })
            }
        })
    })
}

module.exports = {
    pingMinecraftServer,
    resolveMinecraftAddress
}
