'use strict'

/**
 * Browser-side IPC Bridge for Signed-Runtime Desktop Host mode (desktop-host.js).
 * No-op when running inside Electron (where preload.js already exposes window.yarposeop).
 */
;(function () {
    if (window.yarposeop) return

    const params = new URLSearchParams(window.location.search)
    const token = params.get('token') || ''
    document.body.classList.add('web-host')

    async function apiCall(endpoint, method = 'POST', body = undefined) {
        const res = await fetch(endpoint, {
            method,
            headers: {
                'Content-Type': 'application/json',
                'X-Yar-Token': token
            },
            body: method === 'POST' ? JSON.stringify(body || {}) : undefined
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok) {
            throw new Error(data.error || `요청 실패 (HTTP ${res.status})`)
        }
        return data
    }

    const listeners = {
        state: new Set(),
        progress: new Set(),
        game: new Set(),
        updater: new Set()
    }

    const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`)
    es.addEventListener('state', (e) => {
        const data = JSON.parse(e.data)
        listeners.state.forEach((cb) => cb(data))
    })
    es.addEventListener('progress', (e) => {
        const data = JSON.parse(e.data)
        listeners.progress.forEach((cb) => cb(data))
    })
    es.addEventListener('game', (e) => {
        const data = JSON.parse(e.data)
        listeners.game.forEach((cb) => cb(data))
    })

    window.yarposeop = {
        minimizeWindow: () => {},
        maximizeWindow: () => {},
        closeWindow: () => window.close(),

        getBootstrapState: () => apiCall('/api/bootstrap', 'POST'),
        refreshAll: () => apiCall('/api/refresh', 'POST'),
        selectProfile: (profileId) => apiCall('/api/profile/select', 'POST', { profileId }),

        installOrUpdate: () => apiCall('/api/install-or-update', 'POST'),
        verifyAndRepair: () => apiCall('/api/verify-repair', 'POST'),
        launchGame: () => apiCall('/api/launch', 'POST'),
        resetInstance: (opts) => apiCall('/api/reset', 'POST', opts),

        microsoftLogin: () => apiCall('/api/auth/login', 'POST'),
        microsoftLogout: () => apiCall('/api/auth/logout', 'POST'),

        getSettings: () => apiCall('/api/settings', 'GET'),
        updateSettings: (patch) => apiCall('/api/settings', 'POST', patch),
        pickDirectory: async () => (await apiCall('/api/pick-dir', 'POST')).path,
        pickJavaExecutable: async () => (await apiCall('/api/pick-java', 'POST')).path,
        detectJava: () => apiCall('/api/java/detect', 'POST'),
        installJava: () => apiCall('/api/java/install', 'POST'),

        openLogsFolder: () => apiCall('/api/support/open-logs', 'POST'),
        openInstanceFolder: () => apiCall('/api/support/open-instance', 'POST'),
        exportDiagnosticBundle: () => apiCall('/api/support/export-bundle', 'POST'),
        openExternalUrl: (url) => apiCall('/api/support/open-url', 'POST', { url }),

        checkLauncherUpdate: () => apiCall('/api/updater/check', 'POST'),
        installLauncherUpdate: () => {},

        onStateChanged: (cb) => { listeners.state.add(cb); return () => listeners.state.delete(cb) },
        onProgress: (cb) => { listeners.progress.add(cb); return () => listeners.progress.delete(cb) },
        onGameEvent: (cb) => { listeners.game.add(cb); return () => listeners.game.delete(cb) },
        onUpdaterEvent: (cb) => { listeners.updater.add(cb); return () => listeners.updater.delete(cb) }
    }
})()
