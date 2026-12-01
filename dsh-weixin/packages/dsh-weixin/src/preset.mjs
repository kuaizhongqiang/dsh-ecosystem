/**
 * Agent preset composition for Weixin sessions (issue #70).
 *
 * The bridge never hand-writes a tool list: it joins the session to a
 * declarative preset. A fresh session mounts the configured preset; a resumed
 * session mounts the preset recorded in its own log, so the recorded
 * composition is never overwritten by a changed setting.
 */

export const DEFAULT_PRESET_ID = 'standard'

/** The preset registry, tolerating both service-property and `get()` access. */
export function resolvePresetService(ctx) {
  return ctx?.agentPresets ?? ctx?.get?.('agentPresets')
}

/**
 * Build the create/resume `setup` callback.
 *
 * `setup` remains composition-only: it reads the Session's recorded preset and
 * mounts it. Nothing is driven from here.
 *
 * @param {object} ctx - plugin context carrying `agentPresets`.
 * @param {object} [options]
 * @param {string} [options.configuredPresetId] - preset for a fresh session.
 * @param {string | null} [options.fallbackPresetId] - persisted preset when the Session records none.
 * @returns {(agentCtx: object, agent: { session?: { id: string } }) => Promise<void>}
 */
export function createPresetSetup(ctx, options = {}) {
  const configuredPresetId =
    typeof options.configuredPresetId === 'string' && options.configuredPresetId !== ''
      ? options.configuredPresetId
      : DEFAULT_PRESET_ID
  const fallbackPresetId =
    typeof options.fallbackPresetId === 'string' && options.fallbackPresetId !== ''
      ? options.fallbackPresetId
      : configuredPresetId

  return async (agentCtx, agent) => {
    const presets = resolvePresetService(ctx)
    if (!presets || typeof presets.mount !== 'function') {
      throw new Error(
        'agent preset registry is unavailable; dsh-weixin needs ctx.agentPresets.mount() for its tool composition',
      )
    }
    let presetId = null
    if (typeof presets.presetForSession === 'function' && agent?.session) {
      presetId = presets.presetForSession(agent.session)
    }
    if (typeof presetId !== 'string' || presetId === '') presetId = fallbackPresetId
    await presets.mount(agentCtx, presetId)
  }
}

/**
 * Read the preset a live Session records, when the service exposes it.
 *
 * @param {object} ctx - plugin context.
 * @param {{ id: string }} [session]
 * @returns {string | null}
 */
export function recordedPreset(ctx, session) {
  const presets = resolvePresetService(ctx)
  if (!session || typeof presets?.presetForSession !== 'function') return null
  const presetId = presets.presetForSession(session)
  return typeof presetId === 'string' && presetId !== '' ? presetId : null
}
