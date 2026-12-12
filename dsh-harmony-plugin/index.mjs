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
 * Cordis entry point. Registration is synchronous so a broken state file or a
 * missing service can never keep the profile from starting.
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

  if (ctx.cliAccounts && typeof ctx.cliAccounts.register === 'function') {
    try {
      const handle = registerCliAccount(ctx, {
        status,
        baseUrl: service.config.publicUrl,
        waitMs: service.config.cliWaitMs,
        log,
      })
      if (typeof handle?.dispose === 'function') disposers.push(() => handle.dispose())
    } catch (error) {
      log('warn', 'harmony connector registration failed', { code: error?.code ?? 'ERROR' })
    }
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

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => disposeAll())
    } catch {
      // `ctx.effect` is a convenience; the returned disposer still works.
    }
  }

  log('debug', 'harmony plugin applied', {
    tools: Boolean(ctx.tools),
    cliAccounts: Boolean(ctx.cliAccounts),
    preStep: typeof ctx.on === 'function',
  })
  return disposeAll
}
