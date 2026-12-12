/**
 * Plugin configuration surface.
 *
 * Pairing has **no** expiry/refresh/revoke knobs by design (design §1.2/§4.4):
 * the only invalidation is the next successful scan. `cliWaitMs` is how long
 * the Plugins-page card waits for that scan, not a QR lifetime.
 *
 * `Config` must be a Standard Schema: cordis validates every profile row with
 * `runtime.Config["~standard"].validate(config)` and crashes on a plain object
 * (issue #114). Keep `@deepseek-ai/schemastery` in `dependencies`, mirroring
 * `dsh-weixin`.
 */

import z from '@deepseek-ai/schemastery'

/** Cordis Config schema; defaults are applied by the loader (design §6.2). */
export const Config = z.object({
  enabled: z.boolean().default(true),
  singleActiveBinding: z.boolean().default(true),
  allowRebindOnScan: z.boolean().default(true),
  logLevel: z.union(['debug', 'info', 'warn', 'error']).default('info'),
  /** Advertised public root used in the QR URL (`https://<domain>`). */
  publicUrl: z.string().default(''),
  /** How long the connector card waits for a scan before returning. */
  cliWaitMs: z.number().default(10 * 60 * 1000),
  /** Hosts a pairing link may point at; empty means "derive from `publicUrl`". */
  authorizationHosts: z.array(z.string()).default([]),
  /** Override the harness home; empty means `$DSH_HOME`. */
  dshHome: z.string().default(''),
})

/**
 * Default configuration as a plain object.
 *
 * `apply()` and the CLI merge this with the validated row config; the schema
 * itself is not spreadable (it carries `~standard`), so keep this the only
 * source of plain defaults.
 * @returns {object}
 */
export default function createConfig() {
  return Config({})
}
