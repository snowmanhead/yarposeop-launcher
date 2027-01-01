'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('yarposeop', {
    // Window controls
    minimizeWindow: () => ipcRenderer.invoke('window:minimize'),
    maximizeWindow: () => ipcRenderer.invoke('window:toggle-maximize'),
    closeWindow: () => ipcRenderer.invoke('window:close'),

    // Core state & metadata
    getBootstrapState: () => ipcRenderer.invoke('app:bootstrap'),
    refreshAll: () => ipcRenderer.invoke('app:refresh'),
    selectProfile: (profileId) => ipcRenderer.invoke('profile:select', profileId),

    // Primary lifecycle actions
    installOrUpdate: () => ipcRenderer.invoke('client:install-or-update'),
    verifyAndRepair: () => ipcRenderer.invoke('client:verify-repair'),
    launchGame: () => ipcRenderer.invoke('client:launch'),
    resetInstance: (opts) => ipcRenderer.invoke('client:reset', opts),

    // Microsoft OAuth (Helios flow - never collects passwords)
    microsoftLogin: () => ipcRenderer.invoke('auth:ms-login'),
    microsoftLogout: () => ipcRenderer.invoke('auth:ms-logout'),

    // Settings
    getSettings: () => ipcRenderer.invoke('settings:get'),
    updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
    pickDirectory: () => ipcRenderer.invoke('settings:pick-dir'),
    pickJavaExecutable: () => ipcRenderer.invoke('settings:pick-java'),
    detectJava: () => ipcRenderer.invoke('java:detect'),
    installJava: () => ipcRenderer.invoke('java:install'),

    // Support & Diagnostics (PDF p.8: local inspect + user-controlled export)
    openLogsFolder: () => ipcRenderer.invoke('support:open-logs'),
    openInstanceFolder: () => ipcRenderer.invoke('support:open-instance'),
    exportDiagnosticBundle: () => ipcRenderer.invoke('support:export-bundle'),
    openExternalUrl: (url) => ipcRenderer.invoke('support:open-url', url),

    // Launcher auto-update
    checkLauncherUpdate: () => ipcRenderer.invoke('updater:check'),
    installLauncherUpdate: () => ipcRenderer.invoke('updater:install'),

    // Events from main process
    onStateChanged: (cb) => {
        const listener = (_e, payload) => cb(payload)
        ipcRenderer.on('app:state', listener)
        return () => ipcRenderer.removeListener('app:state', listener)
    },
    onProgress: (cb) => {
        const listener = (_e, payload) => cb(payload)
        ipcRenderer.on('app:progress', listener)
        return () => ipcRenderer.removeListener('app:progress', listener)
    },
    onGameEvent: (cb) => {
        const listener = (_e, payload) => cb(payload)
        ipcRenderer.on('game:event', listener)
        return () => ipcRenderer.removeListener('game:event', listener)
    },
    onUpdaterEvent: (cb) => {
        const listener = (_e, payload) => cb(payload)
        ipcRenderer.on('updater:event', listener)
        return () => ipcRenderer.removeListener('updater:event', listener)
    }
})
