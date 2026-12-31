'use strict'

const path = require('path')

/**
 * Allowed top-level managed roots inside the isolated Yarposeop instance.
 * Player-owned data (saves/, screenshots/, logs/) is NEVER allowed as a manifest target.
 */
const ALLOWED_ROOT_DIRS = new Set([
    'mods',
    'config',
    'defaultconfigs',
    'resourcepacks',
    'shaderpacks',
    'kubejs'
])

const ALLOWED_ROOT_FILES = new Set([
    'options.txt'
])

/**
 * Blocked executable / dangerous extensions per Security Requirements (PDF p.8).
 */
const BLOCKED_EXTENSIONS = new Set([
    '.exe', '.dll', '.bat', '.cmd', '.ps1', '.vbs', '.vbe',
    '.msi', '.msp', '.scr', '.com', '.pif', '.hta', '.wsf',
    '.sh', '.appimage', '.dmg', '.pkg', '.so', '.dylib', '.reg', '.lnk'
])

/**
 * Protected paths that routine modpack sync/repair MUST NEVER overwrite or delete.
 */
const PROTECTED_TOP_LEVEL = new Set([
    'saves',
    'screenshots',
    'logs',
    'crash-reports',
    'versions',
    'libraries',
    'assets',
    'servers.dat',
    'options.txt',
    'launcher_profiles.json'
])

/**
 * Validate a relative manifest file path and resolve it safely under instanceRoot.
 * Rejects path traversal, drive letters, UNC paths, NUL bytes, protected dirs, and executables.
 */
function validateManifestPath(relPath, instanceRoot) {
    if (typeof relPath !== 'string' || relPath.trim() === '') {
        throw new Error('Manifest file path must be a non-empty string.')
    }
    if (relPath.includes('\0')) {
        throw new Error(`Manifest path contains NUL byte: ${relPath}`)
    }
    if (/^[a-zA-Z]:/.test(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
        throw new Error(`Absolute or drive-qualified path rejected: ${relPath}`)
    }

    const normalized = relPath.replace(/\\/g, '/')
    const segments = normalized.split('/')

    for (const seg of segments) {
        if (seg === '' || seg === '.' || seg === '..') {
            throw new Error(`Path traversal or empty segment rejected: ${relPath}`)
        }
        // Windows reserved device names
        if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(seg)) {
            throw new Error(`Reserved OS filename rejected: ${relPath}`)
        }
    }

    const top = segments[0]
    if (segments.length === 1) {
        if (!ALLOWED_ROOT_FILES.has(top)) {
            throw new Error(`Unexpected root file target rejected: ${relPath}`)
        }
    } else if (!ALLOWED_ROOT_DIRS.has(top)) {
        throw new Error(`Target directory '${top}' is not an approved managed client directory: ${relPath}`)
    }

    const ext = path.extname(segments[segments.length - 1]).toLowerCase()
    if (BLOCKED_EXTENSIONS.has(ext)) {
        throw new Error(`Blocked executable payload rejected (${ext}): ${relPath}`)
    }

    if (instanceRoot) {
        const resolvedRoot = path.resolve(instanceRoot)
        const resolvedTarget = path.resolve(resolvedRoot, ...segments)
        const relativeCheck = path.relative(resolvedRoot, resolvedTarget)
        if (relativeCheck.startsWith('..') || path.isAbsolute(relativeCheck)) {
            throw new Error(`Resolved path escapes instance root: ${relPath}`)
        }
        return {
            normalized,
            segments,
            topDir: top,
            absolutePath: resolvedTarget
        }
    }

    return {
        normalized,
        segments,
        topDir: top,
        absolutePath: null
    }
}

/**
 * Validate download URL (must be https:// in production, http://localhost / 127.0.0.1 allowed for local testing).
 */
function validateArtifactUrl(rawUrl, options = {}) {
    let parsed
    try {
        parsed = new URL(rawUrl)
    } catch {
        throw new Error(`Invalid artifact URL: ${rawUrl}`)
    }
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1'
    if (parsed.protocol === 'https:') {
        return parsed.toString()
    }
    if (parsed.protocol === 'http:' && (isLocal || options.allowInsecureHttp)) {
        return parsed.toString()
    }
    throw new Error(`Artifact URL must use HTTPS (got ${parsed.protocol}): ${rawUrl}`)
}

module.exports = {
    ALLOWED_ROOT_DIRS,
    ALLOWED_ROOT_FILES,
    BLOCKED_EXTENSIONS,
    PROTECTED_TOP_LEVEL,
    validateManifestPath,
    validateArtifactUrl
}
