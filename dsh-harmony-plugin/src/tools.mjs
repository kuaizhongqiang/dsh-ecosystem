/**
 * Native Harmony tools for every dsh session.
 *
 * Two read-only tools: `harmony_status` (single-slot binding state) and
 * `harmony_devices` (the bound device list, at most one entry). Neither can
 * change a binding: pairing and rebinding only happen through the QR scan, and
 * there is no revoke path by design (§4.4).
 *
 * Definitions follow the `ctx.tools.register` contract used by the other
 * ecosystem plugins (plain objects, `output.schema` + `output.render`), so this
 * module stays loadable without `@deepseek-ai/dsh-tools`.
 */

export const TOOL_NAMES = Object.freeze(['harmony_status', 'harmony_devices'])

const STATUS_OUTPUT = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: [
    'enabled',
    'bound',
    'status',
    'slotIdPrefix',
    'deviceKeyPrefix',
    'devicePubKeyPrefix',
    'name',
    'sessionId',
    'pairCode',
    'updatedAt',
  ],
  properties: {
    enabled: { type: 'boolean' },
    bound: { type: 'boolean' },
    status: { type: 'string' },
    slotIdPrefix: { type: 'string' },
    deviceKeyPrefix: { type: 'string' },
    devicePubKeyPrefix: { type: 'string' },
    name: { type: 'string' },
    sessionId: { type: 'string' },
    updatedAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    replacedDeviceKeyPrefix: { type: 'string' },
    reason: { type: 'string' },
  },
})

const DEVICES_OUTPUT = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['count', 'devices'],
  properties: {
    count: { type: 'integer' },
    devices: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'slotIdPrefix',
          'deviceKeyPrefix',
          'devicePubKeyPrefix',
          'name',
          'sessionId',
          'status',
          'updatedAt',
        ],
        properties: {
          slotIdPrefix: { type: 'string' },
          deviceKeyPrefix: { type: 'string' },
          devicePubKeyPrefix: { type: 'string' },
          name: { type: 'string' },
          sessionId: { type: 'string' },
          status: { type: 'string' },
          updatedAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
        },
      },
    },
  },
})

function defineTool({ name, description, parameters, output, execute, render }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: output,
      render: (_args, value) => [{ type: 'text', text: render(value) }],
    },
    async execute(args, exec) {
      return execute(args, exec)
    },
    isConcurrencySafe: () => true,
  }
}

function renderStatus(value) {
  if (!value.enabled) return 'Harmony 插件已关闭。'
  if (!value.bound) {
    const code = typeof value.pairCode === 'string' && value.pairCode !== ''
      ? `当前配对码：${value.pairCode}`
      : '还没有配对码：在「插件 → 鸿蒙」点「扫码绑定」生成一个。'
    return `Harmony 未绑定设备（状态：${value.status}）。\n${code}\n把配对码或整条配对链接交给鸿蒙 App 即可完成绑定。`
  }
  return [
    `已绑定设备：${value.name === '' ? '未命名' : value.name}`,
    `槽位：${value.slotIdPrefix}…`,
    `设备：${value.deviceKeyPrefix}…`,
    `会话：${value.sessionId === '' ? '未建立' : value.sessionId}`,
    `状态：${value.status}`,
  ].join('\n')
}

function renderDevices(value) {
  if (value.count === 0) return '没有已绑定的鸿蒙设备。'
  return value.devices
    .map(
      (device) =>
        `- ${device.name === '' ? '未命名设备' : device.name}｜槽位 ${device.slotIdPrefix}…｜设备 ${device.deviceKeyPrefix}…｜${device.status}`,
    )
    .join('\n')
}

/**
 * Build the tool definitions without registering them.
 * @param {{ status: () => Promise<object>, enabled?: boolean }} runtime
 * @returns {object[]}
 */
export function createHarmonyTools(runtime) {
  if (!runtime || typeof runtime.status !== 'function') {
    throw new TypeError('createHarmonyTools requires runtime.status()')
  }

  return [
    defineTool({
      name: 'harmony_status',
      description: 'Show the HarmonyOS single-slot pairing state (bound device, slot prefix, session id).',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: STATUS_OUTPUT,
      async execute() {
        const view = await runtime.status()
        return {
          enabled: runtime.enabled !== false,
          bound: view.bound === true,
          status: String(view.status ?? 'waiting'),
          slotIdPrefix: String(view.slotIdPrefix ?? ''),
          deviceKeyPrefix: String(view.deviceKeyPrefix ?? ''),
          devicePubKeyPrefix: String(view.devicePubKeyPrefix ?? ''),
          name: String(view.name ?? ''),
          sessionId: String(view.sessionId ?? ''),
          pairCode: String(view.pairCode ?? ''),
          updatedAt: Number.isFinite(view.updatedAt) ? view.updatedAt : null,
          ...(typeof view.replacedDeviceKeyPrefix === 'string' && view.replacedDeviceKeyPrefix !== ''
            ? { replacedDeviceKeyPrefix: view.replacedDeviceKeyPrefix }
            : {}),
          ...(typeof view.reason === 'string' && view.reason !== '' ? { reason: view.reason } : {}),
        }
      },
      render: renderStatus,
    }),
    defineTool({
      name: 'harmony_devices',
      description: 'List the bound HarmonyOS device (single slot: zero or one entry).',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: DEVICES_OUTPUT,
      async execute() {
        const view = await runtime.status()
        const devices =
          view.bound === true
            ? [
                {
                  slotIdPrefix: String(view.slotIdPrefix ?? ''),
                  deviceKeyPrefix: String(view.deviceKeyPrefix ?? ''),
                  devicePubKeyPrefix: String(view.devicePubKeyPrefix ?? ''),
                  name: String(view.name ?? ''),
                  sessionId: String(view.sessionId ?? ''),
                  status: String(view.status ?? 'bound'),
                  updatedAt: Number.isFinite(view.updatedAt) ? view.updatedAt : null,
                },
              ]
            : []
        return { count: devices.length, devices }
      },
      render: renderDevices,
    }),
  ]
}

/**
 * Register both tools on a plugin context; returns the disposer.
 * @param {object} ctx
 * @param {{ status: () => Promise<object>, enabled?: boolean }} runtime
 * @returns {() => void}
 */
export function registerHarmonyTools(ctx, runtime) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('registerHarmonyTools requires ctx.tools.register')
  }
  const disposers = []
  try {
    for (const definition of createHarmonyTools(runtime)) {
      const dispose = ctx.tools.register(definition)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
  } catch (error) {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // Best effort: the registration already failed.
      }
    }
    throw error
  }
  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // ignore
      }
    }
  }
}
