/**
 * `wechat_login` fallback tool (issue #68, docs/008-connection-ux.md §4).
 *
 * The Plugins → 微信 connector card is the primary login path. This tool is the
 * in-conversation fallback: it starts the same QR flow and returns the display
 * link plus a status. The link is intentionally returned to the model (the
 * human asked for it), but never written to the account file or the logs.
 */

const LOGIN_OUTPUT = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'status', 'url', 'expiresAt'],
  properties: {
    ok: { type: 'boolean' },
    status: { type: 'string' },
    url: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    expiresAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    message: { type: 'string' },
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
    isConcurrencySafe: () => false,
  }
}

function renderLogin(value) {
  if (!value || value.ok !== true) {
    return `微信登录不可用：${value?.message ?? value?.status ?? '未知原因'}`
  }
  if (value.status === 'connected' || value.status === 'already-connected') {
    return '微信已连接。'
  }
  if (value.status === 'need_verifycode') {
    return '微信要求在手机上输入数字校验码，并回复给我（或使用插件 → 微信 页面完成）。'
  }
  const expires = Number.isFinite(value.expiresAt)
    ? `（有效至 ${new Date(value.expiresAt).toLocaleTimeString('zh-CN')}）`
    : ''
  return value.url
    ? `请在 5 分钟内用微信扫码：${value.url}${expires}`
    : `微信登录状态：${value.status}`
}

/**
 * Register the fallback login tool on the plugin's tool registry.
 *
 * @param {object} ctx - plugin context with `tools.register`.
 * @param {object} options
 * @param {{ login: Function }} options.host
 * @returns {() => void} disposer.
 */
export function registerLoginTool(ctx, options = {}) {
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('registerLoginTool requires ctx.tools.register')
  }
  const host = options.host
  if (!host || typeof host.login !== 'function') {
    throw new TypeError('registerLoginTool requires host.login()')
  }
  return ctx.tools.register(
    defineTool({
      name: 'wechat_login',
      description:
        'Start (or refresh) the WeChat QR login and return the display link. '
        + 'Use it only when the user asks for a login QR code or the connection needs a rescan.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          refresh: {
            type: 'boolean',
            description: 'Replace the current QR code with a fresh one.',
          },
          verifyCode: {
            type: 'string',
            description: 'Numeric PIN shown on the phone when WeChat asks for it.',
          },
        },
      },
      output: LOGIN_OUTPUT,
      async execute(args) {
        const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
        return host.login({
          refresh: input.refresh === true,
          verifyCode: typeof input.verifyCode === 'string' ? input.verifyCode : '',
        })
      },
      render: renderLogin,
    }),
  )
}
