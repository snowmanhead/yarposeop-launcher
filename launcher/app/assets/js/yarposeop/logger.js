'use strict'

const fs = require('fs')
const path = require('path')

const MAX_LOG_BYTES = 5 * 1024 * 1024

/**
 * Scrub authentication tokens, bearer headers, passwords, and JWTs from any log text
 * so credentials NEVER appear in launcher logs or exported diagnostic bundles (PDF p.8).
 */
function scrubSensitiveText(input) {
    if (input == null) return ''
    let str = String(input)
    // Redact JWTs (header.payload.signature)
    str = str.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED_JWT]')
    // Redact --accessToken <val>
    str = str.replace(/(--accessToken\s+)(\S+)/gi, '$1[REDACTED_TOKEN]')
    // Redact Bearer / Authorization tokens
    str = str.replace(/(Bearer\s+)([A-Za-z0-9._~+/=-]+)/gi, '$1[REDACTED_TOKEN]')
    // Redact JSON key/value token/password fields
    str = str.replace(/("(?:access_?token|refresh_?token|password|xbl|xsts|secret|client_?secret|token)"\s*:\s*")([^"]+)(")/gi, '$1[REDACTED]$3')
    // Redact query-string codes/tokens
    str = str.replace(/([?&](?:code|access_token|refresh_token)=)([^&\s]+)/gi, '$1[REDACTED]')
    return str
}

class YarLogger {
    constructor(logsDir) {
        this.logsDir = logsDir
        this.logFilePath = path.join(logsDir, 'launcher.log')
        fs.mkdirSync(logsDir, { recursive: true })
    }

    _rotateIfNeeded() {
        try {
            if (fs.existsSync(this.logFilePath)) {
                const stat = fs.statSync(this.logFilePath)
                if (stat.size > MAX_LOG_BYTES) {
                    const prevPath = path.join(this.logsDir, 'launcher.prev.log')
                    if (fs.existsSync(prevPath)) fs.unlinkSync(prevPath)
                    fs.renameSync(this.logFilePath, prevPath)
                }
            }
        } catch {
            // ignore rotation errors
        }
    }

    write(level, scope, message, detail) {
        const ts = new Date().toISOString()
        const safeMsg = scrubSensitiveText(message)
        let line = `[${ts}] [${level}] [${scope}] ${safeMsg}`
        if (detail !== undefined) {
            const detailStr = detail instanceof Error
                ? (detail.stack || detail.message)
                : (typeof detail === 'string' ? detail : JSON.stringify(detail))
            line += ` | ${scrubSensitiveText(detailStr)}`
        }
        try {
            this._rotateIfNeeded()
            fs.appendFileSync(this.logFilePath, line + '\n', 'utf8')
        } catch {
            // ignore disk write errors if logs dir is temporarily unavailable
        }
        if (level === 'ERROR') {
            console.error(line)
        } else {
            console.log(line)
        }
    }

    info(scope, msg, detail) { this.write('INFO', scope, msg, detail) }
    warn(scope, msg, detail) { this.write('WARN', scope, msg, detail) }
    error(scope, msg, detail) { this.write('ERROR', scope, msg, detail) }
}

module.exports = {
    YarLogger,
    scrubSensitiveText
}
