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

    function openOAuthCompletionModal() {
        return new Promise((resolve, reject) => {
            const overlay = document.createElement('div')
            overlay.className = 'oauth-modal-backdrop'
            overlay.innerHTML = `
                <div class="oauth-modal-card">
                    <h3>Microsoft 계정 로그인 완료</h3>
                    <p class="muted small">
                        방금 열린 Microsoft 공식 로그인 창에서 로그인을 완료하면 브라우저가 빈 페이지(<code>https://login.microsoftonline.com/common/oauth2/nativeclient?code=...</code>)로 이동합니다.<br/>
                        해당 페이지의 <strong>주소창 전체 URL</strong>을 복사해 아래에 붙여넣어 주세요. (비밀번호는 절대 입력하지 않습니다)
                    </p>
                    <input type="text" id="oauth-redirect-input" class="text-input mono" placeholder="https://login.microsoftonline.com/common/oauth2/nativeclient?code=..." />
                    <div class="btn-group top-gap" style="justify-content:flex-end;">
                        <button id="oauth-cancel-btn" class="secondary-btn">취소</button>
                        <button id="oauth-submit-btn" class="gold-btn">로그인 완료</button>
                    </div>
                </div>
            `
            document.body.appendChild(overlay)
            const input = overlay.querySelector('#oauth-redirect-input')
            const cancelBtn = overlay.querySelector('#oauth-cancel-btn')
            const submitBtn = overlay.querySelector('#oauth-submit-btn')
            setTimeout(() => input.focus(), 50)

            const cleanup = () => overlay.remove()

            cancelBtn.onclick = () => {
                cleanup()
                reject(new Error('Microsoft 로그인이 취소되었습니다.'))
            }
            submitBtn.onclick = async () => {
                const val = input.value.trim()
                if (!val) return
                submitBtn.disabled = true
                submitBtn.textContent = '인증 확인 중...'
                try {
                    const acct = await apiCall('/api/auth/complete', 'POST', { redirectUrlOrCode: val })
                    cleanup()
                    resolve(acct)
                } catch (err) {
                    submitBtn.disabled = false
                    submitBtn.textContent = '로그인 완료'
                    alert(err.message || '인증 코드 확인에 실패했습니다.')
                }
            }
        })
    }

    window.yarposeop = {
        minimizeWindow: () => {},
        maximizeWindow: () => {},
        closeWindow: () => window.close(),

        getBootstrapState: () => apiCall('/api/bootstrap', 'POST'),
        refreshAll: () => apiCall('/api/refresh', 'POST'),

        installOrUpdate: () => apiCall('/api/install-or-update', 'POST'),
        verifyAndRepair: () => apiCall('/api/verify-repair', 'POST'),
        launchGame: () => apiCall('/api/launch', 'POST'),
        resetInstance: (opts) => apiCall('/api/reset', 'POST', opts),

        microsoftLogin: async () => {
            await apiCall('/api/auth/start', 'POST')
            return openOAuthCompletionModal()
        },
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
