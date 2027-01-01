'use strict'

const api = window.yarposeop
const DISCORD_FALLBACK_URL = 'https://discord.gg/wtY4zmB8yG'

let currentState = null
let toastTimer = null
let currentSlide = 0

const HERO_SLIDES = [
    {
        titleHtml: '<span class="accent-gold">야르포섭</span>에 오신 것을<br>환영합니다!',
        descHtml: '지금 바로 서버에 접속하고,<br>새로운 모험을 시작해보세요!'
    },
    {
        titleHtml: '<span class="accent-gold">원클릭</span> 자동 설치<br>공식 모드팩 동기화',
        descHtml: 'Minecraft 1.21.11 · NeoForge 21.11.48<br>검증된 18종 모드를 자동으로 유지합니다.'
    },
    {
        titleHtml: '<span class="accent-gold">공식 Discord</span>에서<br>함께 소통해요!',
        descHtml: '패치 노트, 이벤트, 공지사항과<br>실시간 고객지원을 만나보세요.'
    }
]

const $ = (id) => document.getElementById(id)

function showToast(message) {
    const el = $('toast')
    el.textContent = message
    el.classList.remove('hidden')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3600)
}

function switchScreen(name) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'))
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'))
    const target = $(`screen-${name}`)
    if (target) target.classList.add('active')
    const navBtn = document.querySelector(`.nav-item[data-nav="${name}"]`)
    if (navBtn) navBtn.classList.add('active')
}

function setHeroSlide(index) {
    currentSlide = index % HERO_SLIDES.length
    const slide = HERO_SLIDES[currentSlide]
    $('hero-slide-title').innerHTML = slide.titleHtml
    $('hero-slide-desc').innerHTML = slide.descHtml
    document.querySelectorAll('.hero-dot').forEach((dot) => {
        dot.classList.toggle('active', Number(dot.dataset.slide) === currentSlide)
    })
}

function categoryBadge(cat) {
    if (cat === 'patch') return { label: '업데이트', cls: 'patch' }
    if (cat === 'event') return { label: '이벤트', cls: 'event' }
    if (cat === 'maintenance') return { label: '점검', cls: 'maintenance' }
    return { label: '안내', cls: '' }
}

function formatShortDate(dateStr) {
    if (!dateStr) return ''
    const m = /(\d{4})-(\d{2})-(\d{2})/.exec(dateStr)
    if (m) return `${m[2]}.${m[3]}`
    return dateStr
}

function getDiscordUrl() {
    return currentState?.discordUrl || currentState?.settings?.supportUrl || DISCORD_FALLBACK_URL
}

function renderProgress(progress) {
    const panel = $('progress-panel')
    if (!progress) {
        panel.classList.add('hidden')
        return
    }
    panel.classList.remove('hidden')
    $('progress-message').textContent = progress.message || '처리 중...'
    const pct = Math.max(0, Math.min(100, Number(progress.percent || 0)))
    $('progress-percent').textContent = `${pct}%`
    $('progress-fill').style.width = `${pct}%`
}

function renderState(state) {
    if (!state) return
    currentState = state

    const { settings, buttonState, serverStatus, news, pinnedVersions, javaInfo, activeProfile } = state
    const isDebug = activeProfile?.id === 'debug'

    $('sidebar-version').textContent = `v${state.appVersion || '1.0.0'}`

    // Profile switcher tabs (운영 vs 디버그)
    const spCard = $('status-play-card')
    if (spCard) spCard.classList.toggle('is-debug', isDebug)
    const prodBtn = $('btn-profile-prod')
    const debugBtn = $('btn-profile-debug')
    if (prodBtn) prodBtn.classList.toggle('active', !isDebug)
    if (debugBtn) debugBtn.classList.toggle('active', isDebug)
    const chBadge = $('home-channel-badge')
    if (chBadge) {
        chBadge.classList.toggle('hidden', !isDebug)
        chBadge.textContent = isDebug ? 'DEBUG' : ''
    }

    // Account state
    const acct = settings?.account
    const dot = $('account-dot')
    const accName = $('account-name')
    if (acct) {
        dot.classList.add('signed-in')
        accName.textContent = acct.displayName
        $('settings-account-info').textContent = `${acct.displayName} (Microsoft OAuth)`
        $('btn-settings-login').classList.add('hidden')
        $('btn-settings-logout').classList.remove('hidden')
    } else {
        dot.classList.remove('signed-in')
        accName.textContent = 'Microsoft 로그인'
        $('settings-account-info').textContent = '로그인되지 않음'
        $('btn-settings-login').classList.remove('hidden')
        $('btn-settings-logout').classList.add('hidden')
    }

    // Global banner
    const banner = $('global-banner')
    const bannerBadge = $('global-banner-badge')
    const bannerText = $('global-banner-text')
    const bannerAction = $('global-banner-action')
    banner.classList.remove('error')
    bannerAction.classList.add('hidden')

    if (state.blockingError) {
        banner.classList.remove('hidden')
        banner.classList.add('error')
        bannerBadge.textContent = '복구 필요'
        bannerText.textContent = state.blockingError
        bannerAction.textContent = '복구 실행'
        bannerAction.classList.remove('hidden')
        bannerAction.onclick = () => triggerRepair()
    } else if (serverStatus?.maintenance?.active) {
        banner.classList.remove('hidden')
        bannerBadge.textContent = '점검 중'
        bannerText.textContent = serverStatus.maintenance.message || serverStatus.maintenance.title || '서버 점검이 진행 중입니다.'
    } else if (state.offline) {
        banner.classList.remove('hidden')
        bannerBadge.textContent = '오프라인'
        bannerText.textContent = state.offlineMessage || '업데이트 서버에 연결할 수 없어 최신 버전 확인을 완료하지 못했습니다.'
    } else {
        banner.classList.add('hidden')
    }

    // Home Status & Play Card
    const srvDot = $('home-server-dot')
    const srvLbl = $('home-server-label')
    const isMaint = Boolean(serverStatus?.maintenance?.active)
    const isOnline = Boolean(serverStatus?.online)
    srvDot.className = 'status-dot ' + (isMaint ? 'maintenance' : (isOnline ? 'online' : 'offline'))
    srvLbl.className = 'sp-status-text ' + (isMaint ? 'maintenance' : (isOnline ? '' : 'offline'))
    srvLbl.textContent = isMaint ? '서버 점검 중' : (isOnline ? '서버 온라인' : '서버 오프라인')

    $('home-players-label').textContent = isOnline
        ? `${serverStatus.players?.online ?? 0} / ${serverStatus.players?.max ?? 0}`
        : '-- / --'
    $('home-latency-label').textContent = serverStatus?.latencyMs != null
        ? `${serverStatus.latencyMs}ms`
        : '--ms'

    $('home-mc-ver').textContent = pinnedVersions.minecraft
    $('home-nf-ver').textContent = pinnedVersions.neoforge
    const packVer = state.remoteRelease || state.installedRelease || '1.0.0'
    $('home-modpack-ver').textContent = packVer.startsWith('v') ? packVer : `v${packVer}`
    const addrDisplay = serverStatus?.address
        ? (serverStatus.port && Number(serverStatus.port) !== 25565 ? `${serverStatus.address}:${serverStatus.port}` : serverStatus.address)
        : (settings?.serverAddress || 'yar.mcv.kr')
    $('footer-server-addr').textContent = isDebug ? `[디버그] ${addrDisplay}` : addrDisplay

    // Primary CTA Button (strict 7-state PDF logic)
    const cta = $('btn-primary-cta')
    cta.disabled = !buttonState.canTriggerPrimary
    cta.classList.remove('state-error', 'state-update')
    if (buttonState.state === 'blocking_error') cta.classList.add('state-error')
    if (buttonState.state === 'update_required' || buttonState.state === 'not_installed') cta.classList.add('state-update')
    $('primary-cta-label').textContent = buttonState.label
    $('primary-cta-icon').textContent = buttonState.action === 'play' ? '▶' : (buttonState.action === 'repair' ? '⚠' : '↓')
    $('primary-cta-hint').textContent = buttonState.reason || ''

    renderProgress(state.progress)

    // Home 4-row notices card
    const homeNotices = $('home-notices-list')
    const items = news?.items || []
    homeNotices.innerHTML = ''
    if (items.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'muted small'
        empty.textContent = news?.unavailable
            ? '공지사항 서버에 연결할 수 없습니다. 잠시 후 새로고침해 주세요.'
            : '등록된 공지사항이 없습니다.'
        homeNotices.appendChild(empty)
    } else {
        for (const item of items.slice(0, 4)) {
            const row = document.createElement('div')
            row.className = 'home-notice-row'
            row.onclick = () => switchScreen('news')
            const badge = categoryBadge(item.category)

            const pill = document.createElement('span')
            pill.className = `notice-pill ${badge.cls}`
            pill.textContent = badge.label

            const title = document.createElement('span')
            title.className = 'home-notice-title'
            title.textContent = item.title

            const date = document.createElement('span')
            date.className = 'home-notice-date'
            date.textContent = formatShortDate(item.date)

            row.appendChild(pill)
            row.appendChild(title)
            row.appendChild(date)
            homeNotices.appendChild(row)
        }
    }

    // Full News screen
    const linksWrap = $('news-links')
    linksWrap.innerHTML = ''
    const links = (news?.links && news.links.length > 0)
        ? news.links
        : [{ label: '야르포섭 공식 Discord', url: getDiscordUrl() }]
    for (const lnk of links) {
        const b = document.createElement('button')
        b.className = 'secondary-btn'
        b.textContent = lnk.label
        b.onclick = () => api.openExternalUrl(lnk.url)
        linksWrap.appendChild(b)
    }

    const newsList = $('news-list')
    newsList.innerHTML = ''
    if (items.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'card news-item muted'
        empty.textContent = news?.unavailable
            ? '현재 공지사항 서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.'
            : '등록된 공지사항이 없습니다.'
        newsList.appendChild(empty)
    } else {
        for (const item of items) {
            const badge = categoryBadge(item.category)
            const card = document.createElement('article')
            card.className = 'news-item'
            const meta = document.createElement('div')
            meta.className = 'news-meta'
            const tag = document.createElement('span')
            tag.className = `notice-pill ${badge.cls}`
            tag.textContent = badge.label
            const date = document.createElement('span')
            date.textContent = item.date || ''
            meta.appendChild(tag)
            meta.appendChild(date)
            const title = document.createElement('div')
            title.className = 'news-title'
            title.textContent = item.title
            const body = document.createElement('div')
            body.className = 'news-body'
            body.textContent = item.body || item.summary || ''
            card.appendChild(meta)
            card.appendChild(title)
            card.appendChild(body)
            newsList.appendChild(card)
        }
    }

    // Server Status screen
    const maintBox = $('status-maintenance-box')
    if (isMaint) {
        maintBox.classList.remove('hidden')
        $('status-maint-title').textContent = serverStatus.maintenance.title || '서버 점검 중'
        $('status-maint-msg').textContent = serverStatus.maintenance.message || ''
        $('st-maint-badge').textContent = '점검 중'
    } else {
        maintBox.classList.add('hidden')
        $('st-maint-badge').textContent = '정상 운영'
    }
    $('st-online').textContent = isOnline ? '온라인' : '오프라인'
    $('st-online').style.color = isOnline ? '#16a34a' : '#dc2626'
    $('st-latency').textContent = serverStatus?.latencyMs != null
        ? `응답 속도: ${serverStatus.latencyMs} ms`
        : '서버에 연결할 수 없습니다.'
    $('st-players').textContent = isOnline
        ? `${serverStatus.players?.online ?? 0} / ${serverStatus.players?.max ?? 0}`
        : '-- / --'
    $('st-motd').textContent = serverStatus?.motd || '야르포섭 공식 서버'
    $('st-address').textContent = addrDisplay
    $('st-mc').textContent = serverStatus?.versions?.minecraft || pinnedVersions.minecraft
    $('st-nf').textContent = serverStatus?.versions?.neoforge || pinnedVersions.neoforge
    $('st-modpack').textContent = `${serverStatus?.versions?.modpack || packVer} (${activeProfile?.channel || 'stable'})`
    $('st-java').textContent = javaInfo ? `Java ${javaInfo.rawVersion}` : `Java ${pinnedVersions.java}`

    // Settings screen
    if (settings) {
        $('input-data-root').value = settings.dataRoot
        $('settings-instance-path').textContent = `활성 격리 인스턴스 (${activeProfile?.label || '운영'}): ${settings.instanceDir}`
        const dbgSrv = settings.profileServers?.debug
        if (dbgSrv) {
            if ($('input-debug-host')) $('input-debug-host').value = dbgSrv.host || 'localhost'
            if ($('input-debug-port')) $('input-debug-port').value = dbgSrv.port || 25565
        }
        const minSlider = $('range-min-ram')
        const maxSlider = $('range-max-ram')
        minSlider.min = settings.memory.minAllowed
        minSlider.max = settings.memory.maxAllowed
        maxSlider.min = settings.memory.minAllowed
        maxSlider.max = settings.memory.maxAllowed
        minSlider.value = settings.memory.minMB
        maxSlider.value = settings.memory.maxMB
        $('label-min-ram').textContent = `${settings.memory.minMB} MB`
        $('label-max-ram').textContent = `${settings.memory.maxMB} MB`
        $('input-java-path').value = settings.javaPath || 'auto'
        $('java-status-text').textContent = javaInfo
            ? `감지됨: Java ${javaInfo.rawVersion} (64-bit) — ${javaInfo.path}`
            : `Java ${pinnedVersions.java} (64-bit)가 감지되지 않았습니다. 설치 시 자동 다운로드됩니다.`
        $('input-win-w').value = settings.window.width
        $('input-win-h').value = settings.window.height
        $('chk-fullscreen').checked = Boolean(settings.window.fullscreen)
        $('select-launch-behavior').value = settings.launcherBehavior.onGameLaunch
        $('input-release-url').value = settings.releaseServiceUrl
    }

    // Support screen
    if ($('sup-profile')) $('sup-profile').textContent = `${activeProfile?.label || '운영'} (${activeProfile?.channel || 'stable'}) · v${state.appVersion}`
    $('sup-release-id').textContent = state.installedRelease || '미설치'
    $('sup-mc-nf').textContent = `${pinnedVersions.minecraft} / NF ${pinnedVersions.neoforge}`
    $('sup-java').textContent = javaInfo ? javaInfo.rawVersion : '미감지'
    const errBox = $('sup-last-error')
    if (state.lastErrorSummary || state.blockingError) {
        errBox.classList.remove('hidden')
        errBox.textContent = `최근 오류 요약: ${state.lastErrorSummary || state.blockingError}`
    } else {
        errBox.classList.add('hidden')
    }
}

async function copyServerAddress() {
    const addr = currentState?.serverStatus?.address || currentState?.settings?.serverAddress || 'yar.mcv.kr'
    try {
        await navigator.clipboard.writeText(addr)
        showToast(`서버 주소(${addr})가 복사되었습니다.`)
    } catch {
        showToast(`서버 주소: ${addr}`)
    }
}

async function triggerLogin() {
    try {
        const acct = await api.microsoftLogin()
        showToast(`${acct.displayName} 계정으로 로그인되었습니다.`)
    } catch (err) {
        showToast(err.message || '로그인에 실패했습니다.')
    }
}

async function triggerLogout() {
    await api.microsoftLogout()
    showToast('로그아웃되었습니다.')
}

async function triggerInstallOrUpdate() {
    try {
        const res = await api.installOrUpdate()
        showToast(`야르포섭 v${res.release} 동기화가 완료되었습니다.`)
    } catch (err) {
        showToast(`설치/업데이트 실패: ${err.message}`)
    }
}

async function triggerRepair() {
    try {
        const res = await api.verifyAndRepair()
        showToast(`무결성 검사 및 복구 완료 (v${res.release})`)
    } catch (err) {
        showToast(`복구 실패: ${err.message}`)
    }
}

async function triggerPlay() {
    try {
        await api.launchGame()
        showToast('야르포섭 마인크래프트를 실행합니다.')
    } catch (err) {
        showToast(err.message || '게임 실행에 실패했습니다.')
    }
}

// Window controls
$('win-min').onclick = () => api.minimizeWindow()
$('win-max').onclick = () => api.maximizeWindow()
$('win-close').onclick = () => api.closeWindow()
$('btn-refresh').onclick = async () => {
    showToast('서버 상태와 릴리즈 정보를 새로고침합니다...')
    renderState(await api.refreshAll())
}
$('btn-status-refresh').onclick = async () => {
    renderState(await api.refreshAll())
    showToast('서버 상태를 갱신했습니다.')
}

// Profile switcher (운영 / 디버그)
document.querySelectorAll('.profile-tab').forEach((tab) => {
    tab.addEventListener('click', async () => {
        const targetProfile = tab.dataset.profile
        if (!targetProfile || targetProfile === currentState?.activeProfile?.id) return
        try {
            showToast(targetProfile === 'debug' ? '디버그 인스턴스로 전환합니다...' : '운영 인스턴스로 전환합니다...')
            const nextState = await api.selectProfile(targetProfile)
            renderState(nextState)
        } catch (err) {
            showToast(err.message || '인스턴스 전환에 실패했습니다.')
        }
    })
})

// Navigation
document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => switchScreen(btn.dataset.nav))
})

// Hero carousel dots
document.querySelectorAll('.hero-dot').forEach((dot) => {
    dot.addEventListener('click', () => setHeroSlide(Number(dot.dataset.slide)))
})
setInterval(() => {
    if ($('screen-home').classList.contains('active')) {
        setHeroSlide((currentSlide + 1) % HERO_SLIDES.length)
    }
}, 7500)

// Account & Discord buttons
$('btn-sidebar-account').onclick = () => {
    if (currentState?.settings?.account) switchScreen('settings')
    else triggerLogin()
}
$('btn-sidebar-discord').onclick = () => api.openExternalUrl(getDiscordUrl())
$('btn-status-discord').onclick = () => api.openExternalUrl(getDiscordUrl())
$('btn-support-community').onclick = () => api.openExternalUrl(getDiscordUrl())

$('btn-settings-login').onclick = triggerLogin
$('btn-settings-logout').onclick = triggerLogout

// Primary CTA
$('btn-primary-cta').onclick = () => {
    const action = currentState?.buttonState?.action
    if (action === 'install' || action === 'update') triggerInstallOrUpdate()
    else if (action === 'repair') triggerRepair()
    else if (action === 'login') triggerLogin()
    else if (action === 'play') triggerPlay()
}

// Quick menu tiles
$('qm-verify').onclick = triggerRepair
$('qm-update').onclick = async () => {
    const snap = await api.refreshAll()
    renderState(snap)
    if (snap.updateRequired || !snap.isInstalled) {
        triggerInstallOrUpdate()
    } else if (!snap.offline) {
        showToast('이미 최신 버전입니다.')
    }
}
$('qm-logs').onclick = async () => {
    const res = await api.openLogsFolder()
    showToast(`로그 폴더를 열었습니다: ${res.opened}`)
}

// Footer & Status copy address
$('btn-footer-copy').onclick = copyServerAddress
$('btn-copy-address').onclick = copyServerAddress

// Settings handlers
$('range-min-ram').oninput = (e) => { $('label-min-ram').textContent = `${e.target.value} MB` }
$('range-max-ram').oninput = (e) => { $('label-max-ram').textContent = `${e.target.value} MB` }

$('btn-pick-dir').onclick = async () => {
    const dir = await api.pickDirectory()
    if (dir) $('input-data-root').value = dir
}
$('btn-open-instance').onclick = () => api.openInstanceFolder()
$('btn-pick-java').onclick = async () => {
    const p = await api.pickJavaExecutable()
    if (p) $('input-java-path').value = p
}
$('btn-auto-java').onclick = async () => {
    $('input-java-path').value = 'auto'
    await api.detectJava()
    showToast('Java 런타임을 다시 감지했습니다.')
}
$('btn-install-java').onclick = async () => {
    try {
        showToast('Java 21 런타임 자동 설치를 시작합니다...')
        const info = await api.installJava()
        showToast(`Java ${info.rawVersion} 설치가 완료되었습니다.`)
    } catch (err) {
        showToast(`Java 설치 실패: ${err.message}`)
    }
}

$('btn-save-settings').onclick = async () => {
    try {
        await api.updateSettings({
            dataRoot: $('input-data-root').value,
            memory: {
                minMB: Number($('range-min-ram').value),
                maxMB: Number($('range-max-ram').value)
            },
            javaPath: $('input-java-path').value || 'auto',
            window: {
                width: Number($('input-win-w').value) || 1280,
                height: Number($('input-win-h').value) || 720,
                fullscreen: $('chk-fullscreen').checked
            },
            launcherBehavior: {
                onGameLaunch: $('select-launch-behavior').value
            },
            releaseServiceUrl: $('input-release-url').value,
            debugServer: {
                host: $('input-debug-host')?.value || 'localhost',
                port: Number($('input-debug-port')?.value) || 25565
            }
        })
        await api.refreshAll()
        showToast('설정이 저장되었습니다.')
    } catch (err) {
        showToast(`설정 저장 실패: ${err.message}`)
    }
}

$('btn-settings-repair').onclick = triggerRepair
$('btn-support-repair').onclick = triggerRepair
$('btn-check-launcher-update').onclick = async () => {
    const res = await api.checkLauncherUpdate()
    showToast(res.ok ? '런처 업데이트 확인을 요청했습니다.' : `업데이트 확인 불가: ${res.error}`)
}

$('btn-open-logs').onclick = async () => {
    const res = await api.openLogsFolder()
    showToast(`로그 폴더를 열었습니다: ${res.opened}`)
}

$('btn-export-bundle').onclick = async () => {
    try {
        const res = await api.exportDiagnosticBundle()
        if (res.canceled) return
        $('export-result').textContent = `저장 완료: ${res.destZipPath} (${res.includedFiles.length}개 항목 포함, 인증 정보 제외됨)`
        showToast('진단 번들 ZIP이 저장되었습니다.')
    } catch (err) {
        showToast(`진단 번들 내보내기 실패: ${err.message}`)
    }
}

$('btn-support-reset').onclick = async () => {
    const label = currentState?.activeProfile?.label || '운영'
    const ok = window.confirm(`[${label}] 인스턴스의 모드·설정·런타임 파일을 초기화합니다. 다른 인스턴스와 플레이어 월드(saves)는 보존됩니다. 계속할까요?`)
    if (!ok) return
    try {
        await api.resetInstance({ preserveSaves: true })
        showToast('인스턴스가 초기화되었습니다. 홈에서 다시 설치할 수 있습니다.')
    } catch (err) {
        showToast(`초기화 실패: ${err.message}`)
    }
}

// Push events
api.onStateChanged((snap) => renderState(snap))
api.onProgress((p) => renderProgress(p))
api.onGameEvent((evt) => {
    if (evt.crashed) showToast(evt.summary)
    else showToast('마인크래프트가 종료되었습니다.')
})
api.onUpdaterEvent((upd) => {
    if (upd.status === 'downloaded') {
        showToast(`새 런처 버전(${upd.info?.version})이 준비되었습니다. 종료 시 자동 적용됩니다.`)
    }
})

// Bootstrap
api.getBootstrapState().then(renderState).catch((err) => {
    showToast(`초기화 오류: ${err.message}`)
})
