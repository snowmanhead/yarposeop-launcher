'use strict'

const PUBLIC_KEY_PEM = require('./public-key')

const PROFILES = {
    prod: {
        id: 'prod',
        label: '운영',
        fullLabel: '운영 서버',
        instanceId: 'yarposeop',
        channel: 'stable',
        serverName: '야르포섭',
        defaultServerHost: 'yar.mcv.kr',
        defaultServerPort: 25565
    },
    debug: {
        id: 'debug',
        label: '디버그',
        fullLabel: '디버그 서버',
        instanceId: 'yarposeop-debug',
        channel: 'debug',
        serverName: '야르포섭 [디버그]',
        defaultServerHost: 'localhost',
        defaultServerPort: 25565
    }
}

function getProfileMeta(profileId) {
    return PROFILES[profileId] || PROFILES.prod
}

module.exports = {
    APP_NAME: '야르런처',
    APP_ID: 'kr.mcv.yar.launcher',
    BRAND_SHORT: '야르포섭',
    INSTANCE_ID: 'yarposeop',
    PROFILES,
    getProfileMeta,
    SERVER_NAME: '야르포섭',
    SERVER_HOST: 'yar.mcv.kr',
    SERVER_PORT: 25565,
    DEFAULT_MINECRAFT_VERSION: '1.21.11',
    DEFAULT_NEOFORGE_VERSION: '21.11.48',
    DEFAULT_JAVA_MAJOR: 21,
    DEFAULT_CHANNEL: 'stable',
    GITHUB_REPO: 'snowmanhead/yarposeop-launcher',
    DEFAULT_RELEASE_SERVICE_URL: process.env.YAR_RELEASE_URL || 'https://raw.githubusercontent.com/snowmanhead/yarposeop-launcher/main/distribution',
    DISCORD_INVITE_URL: 'https://discord.gg/wtY4zmB8yG',
    DEFAULT_SUPPORT_URL: 'https://discord.gg/wtY4zmB8yG',
    PUBLIC_KEY_PEM
}
