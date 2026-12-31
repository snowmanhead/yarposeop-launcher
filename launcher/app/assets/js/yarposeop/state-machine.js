'use strict'

/**
 * Exact Button and Status Logic per PDF p.4 Table 3 & UI Rule:
 * "Never enable 플레이 while a required installation, integrity check, or blocking update is incomplete."
 */
const PRIMARY_STATES = {
    NOT_INSTALLED: {
        state: 'not_installed',
        label: '게임 설치',
        canPlay: false,
        canTriggerPrimary: true,
        action: 'install'
    },
    INSTALLING: {
        state: 'installing',
        label: '설치 중',
        canPlay: false,
        canTriggerPrimary: false,
        action: 'none'
    },
    UPDATING: {
        state: 'updating',
        label: '업데이트 중',
        canPlay: false,
        canTriggerPrimary: false,
        action: 'none'
    },
    VERIFYING: {
        state: 'verifying',
        label: '검사 중',
        canPlay: false,
        canTriggerPrimary: false,
        action: 'none'
    },
    READY: {
        state: 'ready',
        label: '플레이',
        canPlay: true,
        canTriggerPrimary: true,
        action: 'play'
    },
    RUNNING: {
        state: 'running',
        label: '게임 실행 중',
        canPlay: false,
        canTriggerPrimary: false,
        action: 'none'
    },
    UPDATE_REQUIRED: {
        state: 'update_required',
        label: '업데이트',
        canPlay: false,
        canTriggerPrimary: true,
        action: 'update'
    },
    BLOCKING_ERROR: {
        state: 'blocking_error',
        label: '복구 필요',
        canPlay: false,
        canTriggerPrimary: true,
        action: 'repair'
    }
}

/**
 * Pure deterministic UI state resolver enforcing every PDF rule.
 */
function resolveLauncherButtonState(ctx) {
    if (ctx.gameRunning) {
        return { ...PRIMARY_STATES.RUNNING, reason: '마인크래프트 프로세스가 실행 중입니다.' }
    }
    if (ctx.verifying) {
        return { ...PRIMARY_STATES.VERIFYING, reason: '클라이언트 무결성을 검사하고 있습니다.' }
    }
    if (ctx.installing) {
        return { ...PRIMARY_STATES.INSTALLING, reason: '클라이언트를 설치하고 있습니다.' }
    }
    if (ctx.updating) {
        return { ...PRIMARY_STATES.UPDATING, reason: '모드팩을 업데이트하고 있습니다.' }
    }
    if (ctx.blockingError) {
        return { ...PRIMARY_STATES.BLOCKING_ERROR, reason: ctx.blockingError }
    }
    if (!ctx.isInstalled) {
        return {
            ...PRIMARY_STATES.NOT_INSTALLED,
            canTriggerPrimary: !ctx.offline && !ctx.maintenanceActive,
            reason: ctx.maintenanceActive
                ? '서버 점검 중에는 신규 설치가 일시 제한됩니다.'
                : (ctx.offline ? '오프라인 상태에서는 신규 설치를 진행할 수 없습니다.' : '클라이언트를 처음 설치합니다.')
        }
    }
    if (ctx.updateRequired) {
        return {
            ...PRIMARY_STATES.UPDATE_REQUIRED,
            canTriggerPrimary: !ctx.offline,
            reason: ctx.offline
                ? '업데이트가 필요하지만 네트워크에 연결할 수 없습니다.'
                : `새 버전(${ctx.remoteRelease}) 업데이트가 필요합니다.`
        }
    }
    if (ctx.maintenanceActive) {
        return {
            state: 'maintenance',
            label: '점검 중',
            canPlay: false,
            canTriggerPrimary: false,
            action: 'none',
            reason: ctx.maintenanceMessage || '서버 점검이 진행 중입니다.'
        }
    }
    if (!ctx.integrityVerified && !ctx.offline) {
        return { ...PRIMARY_STATES.VERIFYING, reason: '무결성 확인이 완료되지 않았습니다.' }
    }
    if (!ctx.signedIn) {
        return {
            ...PRIMARY_STATES.READY,
            canPlay: false,
            canTriggerPrimary: true,
            action: 'login',
            label: 'Microsoft 로그인',
            reason: '플레이하려면 Microsoft 계정으로 로그인해 주세요.'
        }
    }
    return {
        ...PRIMARY_STATES.READY,
        reason: ctx.offline
            ? '오프라인 상태: 업데이트 확인을 완료하지 못했습니다. 기존 설치된 클라이언트로 실행할 수 있습니다.'
            : '클라이언트 준비 완료'
    }
}

module.exports = {
    PRIMARY_STATES,
    resolveLauncherButtonState
}
