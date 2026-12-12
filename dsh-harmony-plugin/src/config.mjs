/**
 * Plugin configuration surface.
 *
 * Pairing has **no** expiry/refresh/revoke knobs by design (design §1.2/§4.4):
 * the only invalidation is the next successful scan. `cliWaitMs` is how long
 * the Plugins-page card waits for that scan, not a QR lifetime.
 */
export default function createConfig() {
  return {
    enabled: true,
    singleActiveBinding: true,
    allowRebindOnScan: true,
    logLevel: 'info',
    /** Advertised public root used in the QR URL (`https://<domain>`). */
    publicUrl: '',
    /** How long the connector card waits for a scan before returning. */
    cliWaitMs: 10 * 60 * 1000,
  }
}
