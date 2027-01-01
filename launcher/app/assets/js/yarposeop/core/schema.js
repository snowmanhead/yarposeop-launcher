'use strict'

const { validateManifestPath, validateArtifactUrl } = require('./path-safety')

const VALID_CONTENT_CLASSES = new Set([
    'required-mod',
    'managed-config',
    'optional-client',
    'resource-pack'
])

/**
 * Validate a release manifest structure (PDF p.7 schema + pinned metadata rules).
 */
function validateManifestSchema(manifest, options = {}) {
    if (!manifest || typeof manifest !== 'object') {
        throw new Error('Manifest must be a JSON object.')
    }
    const requiredStrings = ['channel', 'release', 'minecraft', 'neoforge']
    for (const field of requiredStrings) {
        if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
            throw new Error(`Manifest missing pinned required string field: ${field}`)
        }
    }
    // Reject loose version labels per PDF p.6 ("Do not infer them from a loose 1.21.x label")
    if (manifest.minecraft.includes('x') || manifest.minecraft.includes('*')) {
        throw new Error(`Minecraft version must be strictly pinned (got '${manifest.minecraft}').`)
    }
    if (manifest.neoforge.includes('x') || manifest.neoforge.includes('*')) {
        throw new Error(`NeoForge build must be strictly pinned (got '${manifest.neoforge}').`)
    }

    const javaMajor = Number(manifest.java)
    if (!Number.isInteger(javaMajor) || javaMajor < 17) {
        throw new Error(`Manifest missing valid pinned Java major version (got '${manifest.java}').`)
    }

    if (!Array.isArray(manifest.files)) {
        throw new Error('Manifest "files" must be an array.')
    }

    const seenPaths = new Set()
    for (const entry of manifest.files) {
        if (!entry || typeof entry !== 'object') {
            throw new Error('Each manifest file entry must be an object.')
        }
        const checked = validateManifestPath(entry.path)
        if (seenPaths.has(checked.normalized.toLowerCase())) {
            throw new Error(`Duplicate file path in manifest: ${entry.path}`)
        }
        seenPaths.add(checked.normalized.toLowerCase())

        if (!Number.isInteger(entry.size) || entry.size < 0) {
            throw new Error(`Invalid file size for ${entry.path}`)
        }
        if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
            throw new Error(`Invalid SHA-256 hex digest for ${entry.path}`)
        }
        validateArtifactUrl(entry.url, options)

        if (entry.class && !VALID_CONTENT_CLASSES.has(entry.class)) {
            throw new Error(`Invalid content class '${entry.class}' for ${entry.path}`)
        }
    }

    return true
}

/**
 * Validate atomic channel pointer document (channels/stable.json).
 */
function validateChannelPointer(pointer, options = {}) {
    if (!pointer || typeof pointer !== 'object') {
        throw new Error('Channel pointer must be a JSON object.')
    }
    if (typeof pointer.channel !== 'string' || !pointer.channel.trim()) {
        throw new Error('Channel pointer missing channel name.')
    }
    if (typeof pointer.release !== 'string' || !pointer.release.trim()) {
        throw new Error('Channel pointer missing release ID.')
    }
    if (typeof pointer.manifestUrl !== 'string' || !pointer.manifestUrl.trim()) {
        throw new Error('Channel pointer missing manifestUrl.')
    }
    validateArtifactUrl(pointer.manifestUrl, options)
    if (typeof pointer.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(pointer.manifestSha256)) {
        throw new Error('Channel pointer missing valid manifestSha256.')
    }
    return true
}

module.exports = {
    VALID_CONTENT_CLASSES,
    validateManifestSchema,
    validateChannelPointer
}
