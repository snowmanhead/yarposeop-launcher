'use strict'

const { RestResponseStatus } = require('helios-core/common')
const { MicrosoftAuth, MicrosoftErrorCode } = require('helios-core/microsoft')
const { AZURE_CLIENT_ID } = require('../ipcconstants')

function formatMsError(code) {
    switch (code) {
        case MicrosoftErrorCode.NO_PROFILE:
            return '이 Microsoft 계정에 Minecraft Java Edition 프로필이 없습니다.'
        case MicrosoftErrorCode.NO_XBOX_ACCOUNT:
            return 'Xbox Live 계정이 없습니다. Xbox.com에서 프로필을 생성한 뒤 다시 시도해 주세요.'
        case MicrosoftErrorCode.XBL_BANNED:
            return '이 계정에서는 Xbox Live 서비스를 이용할 수 없습니다.'
        case MicrosoftErrorCode.UNDER_18:
            return '미성년자 계정은 가족 그룹 설정에서 성인 승인이 필요합니다.'
        default:
            return 'Microsoft 인증 중 오류가 발생했습니다. 다시 로그인해 주세요.'
    }
}

function calcExpiry(nowMs, expiresInSec) {
    return nowMs + Math.max(0, (Number(expiresInSec) - 30) * 1000)
}

/**
 * Reuse Helios Core's official Microsoft OAuth token exchange chain:
 * AuthCode/RefreshToken -> MS Token -> XBL -> XSTS -> MC Access Token -> MC Profile.
 * Never touches or stores Microsoft passwords (PDF p.5 & p.8).
 */
async function exchangeMicrosoftCode(codeOrRefresh, isRefresh = false) {
    const tokenRes = await MicrosoftAuth.getAccessToken(codeOrRefresh, isRefresh, AZURE_CLIENT_ID)
    if (tokenRes.responseStatus === RestResponseStatus.ERROR) {
        throw new Error(formatMsError(tokenRes.microsoftErrorCode))
    }
    const msToken = tokenRes.data

    const xblRes = await MicrosoftAuth.getXBLToken(msToken.access_token)
    if (xblRes.responseStatus === RestResponseStatus.ERROR) {
        throw new Error(formatMsError(xblRes.microsoftErrorCode))
    }

    const xstsRes = await MicrosoftAuth.getXSTSToken(xblRes.data)
    if (xstsRes.responseStatus === RestResponseStatus.ERROR) {
        throw new Error(formatMsError(xstsRes.microsoftErrorCode))
    }

    const mcRes = await MicrosoftAuth.getMCAccessToken(xstsRes.data)
    if (mcRes.responseStatus === RestResponseStatus.ERROR) {
        throw new Error(formatMsError(mcRes.microsoftErrorCode))
    }

    const profileRes = await MicrosoftAuth.getMCProfile(mcRes.data.access_token)
    if (profileRes.responseStatus === RestResponseStatus.ERROR) {
        throw new Error(formatMsError(profileRes.microsoftErrorCode))
    }

    const now = Date.now()
    const xuid = xstsRes.data?.DisplayClaims?.xui?.[0]?.uhs || ''
    return {
        uuid: profileRes.data.id,
        displayName: profileRes.data.name,
        xuid,
        accessToken: mcRes.data.access_token,
        expiresAt: calcExpiry(now, mcRes.data.expires_in),
        microsoft: {
            access_token: msToken.access_token,
            refresh_token: msToken.refresh_token,
            expires_at: calcExpiry(now, msToken.expires_in)
        }
    }
}

async function ensureFreshMicrosoftSession(configManager, logger) {
    const acct = configManager.getDecryptedAccount()
    if (!acct) return null

    if (acct.accessToken && Date.now() < (acct.expiresAt || 0)) {
        return acct
    }

    if (!acct.microsoft?.refresh_token) {
        return null
    }

    try {
        if (logger) logger.info('MsAuth', 'Refreshing expired Minecraft/Microsoft session token...')
        const refreshed = await exchangeMicrosoftCode(acct.microsoft.refresh_token, true)
        configManager.setMicrosoftAccount(refreshed)
        return refreshed
    } catch (err) {
        if (logger) logger.warn('MsAuth', 'Token refresh failed; re-login required.', err.message)
        return null
    }
}

module.exports = {
    AZURE_CLIENT_ID,
    exchangeMicrosoftCode,
    ensureFreshMicrosoftSession
}
