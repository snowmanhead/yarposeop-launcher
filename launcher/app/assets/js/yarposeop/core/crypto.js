'use strict'

const crypto = require('crypto')
const fs = require('fs')

/**
 * Deterministic canonical JSON serialization (recursively sorted object keys).
 * Ensures Ed25519 signatures remain valid across serialization boundaries.
 */
function canonicalStringify(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value)
    }
    if (Array.isArray(value)) {
        return '[' + value.map(canonicalStringify).join(',') + ']'
    }
    const keys = Object.keys(value).sort()
    const entries = keys
        .filter((k) => value[k] !== undefined)
        .map((k) => JSON.stringify(k) + ':' + canonicalStringify(value[k]))
    return '{' + entries.join(',') + '}'
}

/**
 * Strip signature envelope fields before signing/verifying payload.
 */
function stripSignature(obj) {
    const copy = { ...obj }
    delete copy.signature
    delete copy.signatureAlgorithm
    return copy
}

/**
 * Generate a new Ed25519 PEM keypair for signing release manifests and channel pointers.
 */
function generateSigningKeyPair() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    return { publicKey, privateKey }
}

/**
 * Sign a JSON object with an Ed25519 private key PEM.
 * Returns a new object with signatureAlgorithm and base64 signature attached.
 */
function signDocument(doc, privateKeyPem) {
    const unsigned = stripSignature(doc)
    const payload = Buffer.from(canonicalStringify(unsigned), 'utf8')
    const sig = crypto.sign(null, payload, privateKeyPem)
    return {
        ...unsigned,
        signatureAlgorithm: 'ed25519',
        signature: sig.toString('base64')
    }
}

/**
 * Verify a signed JSON document against an Ed25519 public key PEM.
 * Returns { valid: boolean, reason?: string }.
 */
function verifyDocument(doc, publicKeyPem) {
    if (!doc || typeof doc !== 'object') {
        return { valid: false, reason: 'Document is empty or invalid JSON.' }
    }
    if (doc.signatureAlgorithm !== 'ed25519' || typeof doc.signature !== 'string' || !doc.signature) {
        return { valid: false, reason: 'Missing or unsupported Ed25519 signature.' }
    }
    if (!publicKeyPem) {
        return { valid: false, reason: 'Missing trusted public key for verification.' }
    }
    try {
        const unsigned = stripSignature(doc)
        const payload = Buffer.from(canonicalStringify(unsigned), 'utf8')
        const sigBuf = Buffer.from(doc.signature, 'base64')
        const ok = crypto.verify(null, payload, publicKeyPem, sigBuf)
        return ok ? { valid: true } : { valid: false, reason: 'Ed25519 signature mismatch (tampered or untrusted metadata).' }
    } catch (err) {
        return { valid: false, reason: `Signature verification error: ${err.message}` }
    }
}

/**
 * Stream-compute SHA-256 hex digest and byte size of a file.
 */
function hashFileSha256(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256')
        let size = 0
        const stream = fs.createReadStream(filePath)
        stream.on('data', (chunk) => {
            size += chunk.length
            hash.update(chunk)
        })
        stream.on('error', reject)
        stream.on('end', () => {
            resolve({ sha256: hash.digest('hex'), size })
        })
    })
}

/**
 * Compute SHA-1 hex digest of a file (used for Mojang official library/asset verification).
 */
function hashFileSha1(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha1')
        let size = 0
        const stream = fs.createReadStream(filePath)
        stream.on('data', (chunk) => {
            size += chunk.length
            hash.update(chunk)
        })
        stream.on('error', reject)
        stream.on('end', () => {
            resolve({ sha1: hash.digest('hex'), size })
        })
    })
}

module.exports = {
    canonicalStringify,
    stripSignature,
    generateSigningKeyPair,
    signDocument,
    verifyDocument,
    hashFileSha256,
    hashFileSha1
}
