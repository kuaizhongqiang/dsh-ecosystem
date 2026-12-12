/**
 * Package entry for `@kuaizhongqiang/dsh-harmony` (bundle Host row).
 *
 * This plugin is the remote-dsh half of the HarmonyOS direct connection: it
 * owns the single-slot pairing state (`$DSH_HOME/harmony/*.json`), the
 * Plugins-page "鸿蒙" account card, the `harmony_status` / `harmony_devices`
 * tools, and the `DSH_HARMONY_BIND_V1` control-message handler.
 *
 * It deliberately does **not** mount `webServer` / `connection` / `remote`:
 * the App talks to dsh's own `/api` and `/api/remote.mux`, and this plugin
 * never proxies a message body (design §3.4.4, §6.2).
 */

import { readFileSync } from 'node:fs'

import createConfig, { Config as harmonyConfigSchema } from './src/config.mjs'
import { createBindingListener } from './src/binding.mjs'
import { registerCliAccount } from './src/cli.mjs'
import { createDeviceStore } from './src/devices.mjs'
import { createLogger } from './src/log.mjs'
import { createPairingService } from './src/pairing.mjs'
import { resolveDshHome } from './src/paths.mjs'
import { registerHarmonyTools } from './src/tools.mjs'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

/**
 * Public root advertised by the launcher-compatible `$DSH_HOME/launch-token.json`.
 * @param {string} dshHome
 * @returns {string} the root without query/fragment, or '' when the file is absent or malformed.
 */
function readLaunchTokenUrl(dshHome) {
  try {
    const raw = JSON.parse(readFileSync(new URL('launch-token.json', `file://${dshHome.replace(/\/$/, '')}/`), 'utf8'))
    const url = new URL(String(raw?.url))
    return `${url.protocol}//${url.host}`
  } catch {
    return ''
  }
}

export const version = pkg.version
export const name = 'harmony'
export const inject = ['tools', 'cliAccounts']
/** Cordis Config schema (Standard Schema; issue #114). `createConfig()` owns the plain defaults. */
export const Config = harmonyConfigSchema

/**
 * Build the runtime pieces without touching a Cordis context. Tests and the
 * CLI use this directly; `apply()` wires it into the profile.
 * @param {object} [options]
 * @param {string} [options.dshHome]
 * @param {object} [options.config]
 */
export function createHarmonyService(options = {}) {
  const config = { ...createConfig(), ...(options.config ?? {}) }
  const dshHome = resolveDshHome(options.dshHome ?? config.dshHome)
  const log = createLogger({ dshHome, level: config.logLevel })
  const store = createDeviceStore({ dshHome, log })
  const pairing = createPairingService({ store, log })
  const status = async () => store.redacted()
  const listener = createBindingListener({
    pairing,
    log,
    sessionIdOf: (agent) => agent?.session?.id ?? agent?.sessionId ?? '',
  })
  return { config, dshHome, log, store, pairing, status, listener }
}

/**
 * Cordis entry point.
 *
 * `apply` returns the disposer; it must **not** also call `ctx.effect(() => disposeAll())`.
 * Cordis runs a plain function effect immediately, so that call disposed the freshly
 * registered connector account (and the tools/listener) during activation — the Plugins
 * page then had no account and no "scan to bind" button (issue #117). Registration is
 * still synchronous; the timer only defers it past the current activation turn.
 *
 * @param {object} ctx
 * @param {object} [config]
 * @returns {() => void} disposer
 */
export function apply(ctx, config) {
  const disposers = []
  const disposeAll = () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // A failing disposer must not block the others.
      }
    }
  }
  if (ctx === null || typeof ctx !== 'object') return disposeAll

  const service = createHarmonyService({ dshHome: config?.dshHome, config })

  // `publicUrl` may be unset; the launcher-compatible `launch-token.json` already carries the
  // public root, and the CLI falls back to it. Use the same source here so the Plugins page can
  // validate (and therefore show) the pairing link without extra configuration (issue #119).
  const advertisedUrl = service.config.publicUrl !== ''
    ? service.config.publicUrl
    : readLaunchTokenUrl(service.dshHome)
  const { log, pairing, status } = service

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    try {
      disposers.push(
        registerHarmonyTools(ctx, { enabled: service.config.enabled !== false, status }),
      )
    } catch (error) {
      log('warn', 'harmony tools registration failed', { code: error?.code ?? 'ERROR' })
    }
  }

  {
    // Register one macrotask later: `ctx.cliAccounts.register()` publishes the
    // Plugins-page account through a nested `connectorAccounts` injection, and
    // that service is not reachable yet while this row is still activating. A
    // synchronous call returns a handle but the account never appears, so the
    // page shows no "scan to bind" button (dsh-weixin registers from its async
    // start for the same reason). The disposer cancels the pending timer.
    let disposed = false
    const registerConnector = () => {
      if (disposed) return
      // The service lookup belongs inside the deferred callback: during activation the
      // account surface may not be reachable yet, which is exactly what dropped the card.
      if (!ctx.cliAccounts || typeof ctx.cliAccounts.register !== 'function') {
        log('warn', 'harmony connector service unavailable', {})
        return
      }
      try {
        const handle = registerCliAccount(ctx, {
          status,
          baseUrl: advertisedUrl,
          authorizationHosts: service.config.authorizationHosts,
          waitMs: service.config.cliWaitMs,
          log,
        })
        if (typeof handle?.dispose === 'function') disposers.push(() => handle.dispose())
      } catch (error) {
        log('warn', 'harmony connector registration failed', {
          code: error?.code ?? 'ERROR',
          message: String(error?.message ?? error).slice(0, 200),
        })
      }
    }
    const timer = setTimeout(registerConnector, 0)
    disposers.push(() => {
      disposed = true
      clearTimeout(timer)
    })
  }

  if (typeof ctx.on === 'function') {
    try {
      const dispose = ctx.on('agent/pre-step', service.listener)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      log('warn', 'harmony pre-step listener registration failed', {
        code: error?.code ?? 'ERROR',
      })
    }
  }

  log('debug', 'harmony plugin applied', {
    tools: Boolean(ctx.tools),
    cliAccounts: Boolean(ctx.cliAccounts),
    preStep: typeof ctx.on === 'function',
  })
  return disposeAll
}
