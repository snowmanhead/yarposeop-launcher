#!/usr/bin/env node
'use strict'

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const SERVICE_CONFIG_PATH = path.join(ROOT, 'release-service', 'config.json')

function parseArgs(argv) {
    const args = {}
    for (let i = 2; i < argv.length; i++) {
        const arg = argv[i]
        if (arg.startsWith('--')) {
            const key = arg.slice(2)
            const next = argv[i + 1]
            if (!next || next.startsWith('--')) {
                args[key] = true
            } else {
                args[key] = next
                i++
            }
        }
    }
    return args
}

function setMaintenance(opts = {}) {
    const serviceConfig = JSON.parse(fs.readFileSync(SERVICE_CONFIG_PATH, 'utf8'))
    const storageDir = path.resolve(ROOT, 'release-service', opts.storageDir || serviceConfig.storageDir || './storage')
    const maintPath = path.join(storageDir, 'maintenance.json')

    const active = Boolean(opts.active)
    const state = {
        active,
        title: active ? (opts.title || '서버 점검 중') : '',
        message: active ? (opts.message || '현재 야르포섭 서버 점검이 진행 중입니다. 완료 후 공지사항을 확인해 주세요.') : '',
        updatedAt: new Date().toISOString()
    }

    fs.mkdirSync(storageDir, { recursive: true })
    fs.writeFileSync(maintPath, JSON.stringify(state, null, 2), 'utf8')
    console.log(`[Maintenance] Active=${state.active}${state.active ? ` (${state.title}: ${state.message})` : ''}`)
    return state
}

if (require.main === module) {
    const args = parseArgs(process.argv)
    const active = args.on ? true : (args.off ? false : Boolean(args.active))
    setMaintenance({ active, title: args.title, message: args.message })
}

module.exports = { setMaintenance }
