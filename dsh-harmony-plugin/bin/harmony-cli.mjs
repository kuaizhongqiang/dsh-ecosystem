#!/usr/bin/env node
/**
 * `harmony-cli` — the vendor CLI registered with `ctx.cliAccounts`.
 *
 * Commands:
 *   pair [--base-url <url>] [--token <t>] [--name <n>] [--wait-ms <ms>|--no-wait]
 *        Prints `QR_URL <url>` then waits for the scan (default 10 min); the
 *        pairing slot itself never expires — waiting is a UI convenience.
 *   status --json    credential-free binding snapshot (prefixes only)
 *   devices --json    the single bound device (0 or 1 entries)
 *   bind --payload <json|base64url> [--session-id <id>]
 *        Fallback binding path for tests and for a profile whose pre-step
 *        hook is not wired yet (design §4.3.1 fallback).
 *
 * Token resolution for `pair`, in order: `--token`, `DSH_LAUNCH_TOKEN`,
 * `$DSH_HOME/launch-token.json` (the launcher compatibility file). Base URL
 * resolution: `--base-url`, `DSH_PUBLIC_URL`, then that file's `url` origin.
 * The token is only ever placed inside the printed QR URL; it is never logged
 * and never written to disk by this plugin.
 *
 * Exit codes: 0 ok, 2 usage, 3 missing prerequisite, 4 binding rejected.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseBindPayloadText } from '../src/binding.mjs'
import { createDeviceStore } from '../src/devices.mjs'
import { createLogger } from '../src/log.mjs'
import { createPairingService, normalizeBaseUrl } from '../src/pairing.mjs'
import { resolveDshHome } from '../src/paths.mjs'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const option = (name, fallback = '') => {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = argv[index + 1]
  return typeof value === 'string' && !value.startsWith('--') ? value : fallback
}
const positional = argv.filter((arg, index) => {
  if (arg.startsWith('--')) return false
  const previous = argv[index - 1]
  return previous === undefined || !previous.startsWith('--')
})
const command = positional[0] ?? 'status'
const json = flag('json')

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

function print(value) {
  if (json) {
    process.stdout.write(`${JSON.stringify(value)}\n`)
    return
  }
  if (typeof value === 'string') {
    process.stdout.write(`${value}\n`)
    return
  }
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

function fail(code, message, exitCode = 3) {
  if (json) print({ ok: false, command, version: VERSION, code, message })
  else process.stderr.write(`ERROR ${code}: ${message}\n`)
  process.exitCode = exitCode
}

function usage() {
  process.stdout.write(
    [
      'harmony-cli <command> [options]',
      '',
      '  pair     生成单槽位配对二维码并等待扫码',
      '  status   查看绑定状态（脱敏）',
      '  devices  列出已绑定设备（0 或 1 台）',
      '  bind     用控制消息负载完成绑定（回退路径）',
      '',
      '选项：--json --dsh-home <dir> --base-url <url> --token <t> --name <n>',
      '      --wait-ms <ms> --no-wait --payload <json|base64url> --session-id <id>',
      '      --code <XXXX-XXXX> --device-pubkey <k> --nonce <n> --name <n>',
    ].join('\n') + '\n',
  )
}

/**
 * Read the launcher-compatibility launch token file, if present.
 * @param {string} dshHome
 * @returns {{ token: string, baseUrl: string } | null}
 */
function readLaunchTokenFile(dshHome) {
  try {
    const raw = JSON.parse(readFileSync(join(dshHome, 'launch-token.json'), 'utf8'))
    if (typeof raw?.token !== 'string' || raw.token === '') return null
    let baseUrl = ''
    try {
      const url = new URL(String(raw.url))
      url.search = ''
      url.hash = ''
      baseUrl = url.toString().replace(/\/+$/, '')
    } catch {
      baseUrl = ''
    }
    return { token: raw.token, baseUrl }
  } catch {
    return null
  }
}

function resolveToken(explicit) {
  if (typeof explicit === 'string' && explicit !== '') return { token: explicit, baseUrl: '' }
  const env = process.env.DSH_LAUNCH_TOKEN
  if (typeof env === 'string' && env !== '') return { token: env, baseUrl: '' }
  return null
}

function createService(dshHome) {
  const log = createLogger({
    dshHome,
    level: 'warn',
    onRecord(level, message) {
      process.stderr.write(`[harmony-cli] ${level}: ${message}\n`)
    },
  })
  const store = createDeviceStore({ dshHome, log })
  const pairing = createPairingService({ store, log })
  return { store, pairing }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function commandPair(dshHome) {
  const explicit = resolveToken(option('token'))
  const tokenFile = readLaunchTokenFile(dshHome)
  const token = explicit?.token ?? tokenFile?.token ?? ''
  const baseUrl =
    option('base-url') || process.env.DSH_PUBLIC_URL || tokenFile?.baseUrl || ''

  if (baseUrl === '') {
    fail(
      'NO_PUBLIC_URL',
      '缺少对外基地址：传 --base-url https://<域名>，或设置 DSH_PUBLIC_URL（部署侧 --public-url）。',
    )
    return
  }
  if (token === '') {
    fail(
      'NO_LAUNCH_TOKEN',
      '缺少 dsh 启动凭据：传 --token，或设置 DSH_LAUNCH_TOKEN，或让 launcher 写入 $DSH_HOME/launch-token.json。',
    )
    return
  }

  let loopback = false
  try {
    loopback = normalizeBaseUrl(baseUrl).loopback
  } catch {
    fail('INVALID_BASE_URL', '基地址不是合法的 http(s) URL。', 2)
    return
  }
  if (loopback) {
    process.stderr.write(
      '[harmony-cli] 警告：基地址是回环地址，手机无法直接访问；请用 --base-url 指定公网域名。\n',
    )
  }

  const { store, pairing } = createService(dshHome)
  const started = await pairing.startPair({
    baseUrl,
    token,
    name: option('name'),
  })
  if (!started.ok) {
    fail(started.code, '生成配对槽位失败。')
    return
  }

  // The QR URL is the connector handoff channel; it is never logged.
  process.stdout.write(`QR_URL ${started.qrUrl}\n`)
  // The readable code is the no-camera path: the Plugins page shows it and the App sends it
  // back in the binding message (design §4.2.1).
  process.stdout.write(`PAIR_CODE ${started.pairCode}\n`)

  const waitMs = flag('no-wait')
    ? 0
    : Number(option('wait-ms', String(10 * 60 * 1000)))
  const boundedWait = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0

  if (boundedWait > 0) {
    const deadline = Date.now() + boundedWait
    while (Date.now() < deadline) {
      await sleep(500)
      const view = await store.redacted()
      if (view.status === 'bound' || view.status === 'failed') break
    }
  }

  const view = await store.redacted()
  if (json) {
    print({
      ok: true,
      command,
      version: VERSION,
      bound: view.bound,
      status: view.status,
      slotIdPrefix: view.slotIdPrefix,
      deviceKeyPrefix: view.deviceKeyPrefix,
      sessionId: view.sessionId,
      pairCode: started.pairCode,
      qrUrl: started.qrUrl,
      fragmentKey: started.fragmentKey,
      loopback,
      timedOut: boundedWait > 0 && view.status === 'waiting',
    })
    return
  }
  if (view.bound) {
    print(`已绑定：槽位 ${view.slotIdPrefix}… 设备 ${view.deviceKeyPrefix}… 会话 ${view.sessionId || '未建立'}`)
  } else {
    print(`等待扫码（状态：${view.status}）。二维码一直有效，直到下一次扫码覆盖。`)
  }
}

async function commandStatus(dshHome) {
  const { store } = createService(dshHome)
  const view = await store.redacted()
  if (json) {
    print({ ok: true, command, version: VERSION, ...view })
    return
  }
  print(
    [
      `状态：${view.status}`,
      `已绑定：${view.bound ? '是' : '否'}`,
      `槽位：${view.slotIdPrefix || '无'}`,
      `设备：${view.deviceKeyPrefix || '无'}`,
      `会话：${view.sessionId || '未建立'}`,
    ].join('\n'),
  )
}

async function commandDevices(dshHome) {
  const { store } = createService(dshHome)
  const view = await store.redacted()
  const devices = view.bound
    ? [
        {
          slotIdPrefix: view.slotIdPrefix,
          deviceKeyPrefix: view.deviceKeyPrefix,
          devicePubKeyPrefix: view.devicePubKeyPrefix,
          name: view.name,
          sessionId: view.sessionId,
          status: view.status,
          updatedAt: view.updatedAt,
        },
      ]
    : []
  if (json) {
    print({ ok: true, command, version: VERSION, count: devices.length, devices })
    return
  }
  print(devices.length === 0 ? '没有已绑定的鸿蒙设备。' : devices.map((d) => `${d.name || '未命名'} ${d.slotIdPrefix}…`).join('\n'))
}

async function commandBind(dshHome) {
  const raw = option('payload')
  const file = option('payload-file')
  let text = raw
  if (text === '' && file !== '') {
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      fail('INVALID_MESSAGE', '读不到 --payload-file。', 2)
      return
    }
  }
  // `--code` is the no-camera shorthand: the readable pairing code plus the device key, no payload.
  const code = option('code')
  if (text === '' && code === '') {
    fail('INVALID_MESSAGE', '缺少 --payload（DSH_HARMONY_BIND_V1 的 JSON 负载或 base64url）。', 2)
    return
  }
  let payload = text === '' ? {} : parseBindPayloadText(text)
  if (code !== '') {
    payload = {
      ...(payload ?? {}),
      code,
      ...(option('device-pubkey') === '' ? {} : { devicePubKey: option('device-pubkey') }),
      ...(option('nonce') === '' ? {} : { nonce: option('nonce') }),
      ...(option('name') === '' ? {} : { name: option('name') }),
    }
  }
  if (payload === null) {
    fail('INVALID_MESSAGE', '负载不是合法 JSON。', 4)
    return
  }
  const { pairing } = createService(dshHome)
  const result = await pairing.confirm(payload, { sessionId: option('session-id') })
  if (json) {
    print({ ok: result.ok, command, version: VERSION, ...result })
  } else if (result.ok) {
    print(`绑定成功：槽位 ${result.slotIdPrefix}… 设备 ${result.deviceKeyPrefix}…`)
  } else {
    print(`绑定失败：${result.code}`)
  }
  if (!result.ok) process.exitCode = 4
}

async function main() {
  const dshHome = resolveDshHome(option('dsh-home'))
  switch (command) {
    case 'pair':
      await commandPair(dshHome)
      return
    case 'status':
      await commandStatus(dshHome)
      return
    case 'devices':
      await commandDevices(dshHome)
      return
    case 'bind':
      await commandBind(dshHome)
      return
    case 'help':
    case '--help':
      usage()
      return
    default:
      fail('UNKNOWN_COMMAND', `未知命令：${command}（见 help）`, 2)
  }
}

main().catch((error) => {
  fail(error?.code ?? 'ERROR', String(error?.message ?? error), 1)
})
