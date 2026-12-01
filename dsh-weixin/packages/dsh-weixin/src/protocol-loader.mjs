/**
 * Lazy loader for the vendored iLink protocol layer (`src/protocol/index.mjs`,
 * issue #67).
 *
 * The host entry must stay loadable even while that sibling issue is not
 * merged: `import()` of a missing protocol module resolves to `null`, and the
 * plugin keeps its account store/tools/connector card and reports
 * `protocol-unavailable` instead of failing the whole profile. This is the only
 * place that knows the protocol module's file path.
 */

/**
 * @param {object} [options]
 * @param {(specifier: string) => Promise<object>} [options.importer] - test seam.
 * @returns {Promise<{createIlinkApi: Function, createQrLogin?: Function,
 *   isStaleTokenError?: Function} | null>}
 */
export async function loadProtocolLayer(options = {}) {
  const importer = options.importer ?? ((specifier) => import(specifier))
  let module
  try {
    module = await importer('./protocol/index.mjs')
  } catch (error) {
    if (isMissingProtocolModule(error)) return null
    throw error
  }
  if (!module || typeof module.createIlinkApi !== 'function') return null
  return {
    createIlinkApi: module.createIlinkApi,
    ...(typeof module.createQrLogin === 'function' ? { createQrLogin: module.createQrLogin } : {}),
    ...(typeof module.isStaleTokenError === 'function'
      ? { isStaleTokenError: module.isStaleTokenError }
      : {}),
  }
}

function isMissingProtocolModule(error) {
  if (!error) return false
  const message = typeof error.message === 'string' ? error.message : ''
  const target =
    /[\\/]protocol[\\/]index\.mjs/.test(message) ||
    /[\\/]src[\\/]protocol[\\/]index\.mjs/.test(String(error.url ?? ''))
  if (!target) return false
  return (
    error.code === 'ERR_MODULE_NOT_FOUND' ||
    error.code === 'MODULE_NOT_FOUND' ||
    /Cannot find module|Cannot find package/i.test(message)
  )
}
