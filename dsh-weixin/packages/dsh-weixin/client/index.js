/**
 * Weixin settings page (issue #75) — browser half.
 *
 * The page edits the Host Config schema documented in docs/001-design.md §12
 * through the existing `settings` namespace: every read/write goes through
 * `ctx.configForms.get('weixin')`, so the Host remains the only fact source.
 *
 * Scope after docs/008-connection-ux.md: configuration only. The connection
 * card and QR login live on the Plugins page (`ctx.cliAccounts.register`,
 * issue #68); this page explains that in its Diagnostics group and never
 * starts polling or renders a QR image.
 *
 * No build step: this file registers a lazy factory through
 * `window.__ModuleLoader__` and takes React from the browser module table.
 * Everything the entry needs stays in this one file because the loader treats
 * a relative `require('./…')` as a package-local chunk, not a sibling module.
 */

window.__ModuleLoader__.load({
  id: '@kuaizhongqiang/dsh-weixin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this page. */
    const NS = 'settings.weixin'
    /** Host plugin entry id, which is also the settings namespace. */
    const ENTRY = 'weixin'
    /** Navigation order: after the official sections, before later plugins. */
    const SECTION_ORDER = 60
    /** MiB used by the `security.mediaMaxBytes` editor. */
    const MIB = 1048576
    /** Quiet-hours wire shape, e.g. "23:00-07:00". */
    const QUIET_HOURS = /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/

    const zh = {
      title: '微信',
      behavior: '行为',
      security: '安全',
      notify: '通知',
      diagnostics: '诊断',
      enabled: '启用微信插件',
      enabledHint: '关闭后停止长轮询；工具仍然注册，但发送会被直接拒绝。',
      workspace: '会话工作目录',
      workspaceHint: '微信会话的 cwd，决定文件工具与记忆桶；留空继承默认目录。',
      workspacePlaceholder: '留空使用默认目录',
      defaultPreset: '默认 Preset',
      defaultPresetHint: '新建微信会话使用；可填 standard、ptc、minimal、cordis 或自定义 preset。',
      model: '模型覆盖',
      modelHint: '只影响新建会话；留空跟随 preset 的默认模型。',
      modelPlaceholder: '留空跟随 preset',
      streamingEnabled: '流式回复',
      streamingEnabledHint: '把长回复分段推送到微信。',
      streamingMinInterval: '分段最小间隔（毫秒）',
      streamingMaxChunks: '每回合最多分段',
      streamingPlaceholder: '占位文案延迟（毫秒）',
      streamingPlaceholderHint: '0 表示不发送占位文案。',
      flowIdleDays: '空闲几天后开新会话',
      flowTurns: '会话轮次上限',
      flowDispose: '空闲几分钟后释放 agent',
      allowlist: '额外允许的 peer',
      allowlistHint: '每行一个；绑定者本人始终允许。',
      approvalTimeout: '审批超时（毫秒）',
      maxApprovals: '每回合审批上限',
      dailyInbound: '每日入站上限',
      dailyOutbound: '每日出站上限',
      mediaMax: '出站媒体上限（MiB）',
      mediaMaxHint: '按 MiB 编辑，保存时换算为字节。',
      denyTools: '工具黑名单前缀',
      denyToolsHint: '每行一个前缀；命中的工具对微信会话禁用。',
      notifyTurnEnd: '回合结束时推送',
      notifyError: '出错时推送',
      quietHours: '静默时段',
      quietHoursHint: '格式 23:00-07:00；留空表示不静默。',
      quietHoursPlaceholder: '23:00-07:00',
      logLevel: '日志级别',
      logLevelHint: '日志始终脱敏，不记录 token 与二维码。',
      diagnosticsNote: '连接与二维码在「插件 → 微信」中管理；此页只编辑配置。',
      diagnosticsFallback: '也可在会话里让 agent 使用 wechat_login 获取登录链接。',
      save: '保存',
      saving: '保存中…',
      discard: '撤销',
      saved: '已保存',
      readOnly: '当前设置只读，无法保存。请在本机浏览器中打开。',
      loading: '正在载入配置…',
      unavailable: '微信插件未加载或当前连接不支持编辑配置，暂时无法读取配置。',
      saveFailed: '保存失败：设置只读或已被其他页面修改，已重新载入最新配置。',
      saveError: '保存失败：无法连接设置服务，请稍后重试。',
      conflict: '配置已在其他页面更新，请先载入最新配置。',
      reload: '载入最新',
      invalid: '请检查标红的字段。',
      noChanges: '没有需要保存的更改。',
      requiredNumber: '请填写数字。',
      requiredText: '不能为空。',
      invalidQuietHours: '格式应为 23:00-07:00。',
      invalidSelect: '请选择一个有效值。',
    }

    const en = {
      title: 'WeChat',
      behavior: 'Behavior',
      security: 'Security',
      notify: 'Notifications',
      diagnostics: 'Diagnostics',
      enabled: 'Enable the WeChat plugin',
      enabledHint: 'Turning this off stops long polling; tools stay registered but sends are refused.',
      workspace: 'Session working directory',
      workspaceHint: 'cwd for WeChat sessions, used by file tools and memory buckets; empty inherits the default.',
      workspacePlaceholder: 'Leave empty for the default directory',
      defaultPreset: 'Default preset',
      defaultPresetHint: 'Used for new WeChat sessions: standard, ptc, minimal, cordis, or a custom preset.',
      model: 'Model override',
      modelHint: 'Only affects new sessions; empty follows the preset default.',
      modelPlaceholder: 'Follow the preset',
      streamingEnabled: 'Stream replies',
      streamingEnabledHint: 'Push a long reply to WeChat in segments.',
      streamingMinInterval: 'Minimum gap between segments (ms)',
      streamingMaxChunks: 'Maximum segments per turn',
      streamingPlaceholder: 'Placeholder delay (ms)',
      streamingPlaceholderHint: '0 disables the placeholder message.',
      flowIdleDays: 'New session after idle days',
      flowTurns: 'Turns per session',
      flowDispose: 'Release the agent after idle minutes',
      allowlist: 'Additional allowed peers',
      allowlistHint: 'One per line; the owner is always allowed.',
      approvalTimeout: 'Approval timeout (ms)',
      maxApprovals: 'Approvals per turn',
      dailyInbound: 'Daily inbound limit',
      dailyOutbound: 'Daily outbound limit',
      mediaMax: 'Outbound media limit (MiB)',
      mediaMaxHint: 'Edited in MiB and stored as bytes.',
      denyTools: 'Denied tool prefixes',
      denyToolsHint: 'One prefix per line; matching tools are denied to WeChat sessions.',
      notifyTurnEnd: 'Notify on turn end',
      notifyError: 'Notify on error',
      quietHours: 'Quiet hours',
      quietHoursHint: 'Format 23:00-07:00; leave empty to disable.',
      quietHoursPlaceholder: '23:00-07:00',
      logLevel: 'Log level',
      logLevelHint: 'Logs are always redacted; tokens and QR data are never written.',
      diagnosticsNote: 'Connection and QR login live on Plugins → WeChat; this page only edits configuration.',
      diagnosticsFallback: 'You can also ask the agent to call wechat_login for a login link.',
      save: 'Save',
      saving: 'Saving…',
      discard: 'Discard',
      saved: 'Saved',
      readOnly: 'These settings are read-only and cannot be saved. Open this page on the local browser.',
      loading: 'Loading configuration…',
      unavailable: 'The WeChat plugin is not loaded or this connection cannot edit configuration, so it cannot be read.',
      saveFailed: 'Save failed: the settings are read-only or changed elsewhere; the latest configuration was reloaded.',
      saveError: 'Save failed: the settings service is unreachable. Try again later.',
      conflict: 'Configuration changed on another page. Load the latest values first.',
      reload: 'Load latest',
      invalid: 'Check the highlighted fields.',
      noChanges: 'There are no changes to save.',
      requiredNumber: 'Enter a number.',
      requiredText: 'This field is required.',
      invalidQuietHours: 'Use the 23:00-07:00 format.',
      invalidSelect: 'Choose a valid value.',
    }

    /** Defaults documented in docs/001-design.md §12; used when the Host resolved no value yet. */
    const DEFAULTS = Object.freeze({
      enabled: true,
      workspace: '',
      defaultPreset: 'standard',
      model: '',
      'streaming.enabled': true,
      'streaming.minIntervalMs': 2500,
      'streaming.maxChunksPerTurn': 4,
      'streaming.placeholderAfterMs': 4000,
      'flow.autoNewIdleDays': 7,
      'flow.autoNewTurns': 200,
      'flow.idleDisposeMinutes': 30,
      'security.allowlist': [],
      'security.approvalTimeoutMs': 60000,
      'security.maxApprovalsPerTurn': 3,
      'security.dailyInbound': 200,
      'security.dailyOutbound': 200,
      'security.mediaMaxBytes': 25 * MIB,
      'security.denyToolPrefixes': [],
      'notify.onTurnEnd': false,
      'notify.onError': true,
      'notify.quietHours': '',
      'log.level': 'info',
    })

    /** Sections in page order; each row is a field descriptor. */
    const GROUPS = Object.freeze([
      { id: 'behavior', label: 'behavior', fields: [
        { key: 'enabled', path: ['enabled'], kind: 'boolean', label: 'enabled', hint: 'enabledHint' },
        { key: 'workspace', path: ['workspace'], kind: 'text', label: 'workspace', hint: 'workspaceHint', optional: true, placeholder: 'workspacePlaceholder' },
        { key: 'defaultPreset', path: ['defaultPreset'], kind: 'text', label: 'defaultPreset', hint: 'defaultPresetHint', presets: true },
        { key: 'model', path: ['model'], kind: 'text', label: 'model', hint: 'modelHint', optional: true, placeholder: 'modelPlaceholder' },
        { key: 'streaming.enabled', path: ['streaming', 'enabled'], kind: 'boolean', label: 'streamingEnabled', hint: 'streamingEnabledHint' },
        { key: 'streaming.minIntervalMs', path: ['streaming', 'minIntervalMs'], kind: 'int', min: 0, label: 'streamingMinInterval' },
        { key: 'streaming.maxChunksPerTurn', path: ['streaming', 'maxChunksPerTurn'], kind: 'int', min: 1, label: 'streamingMaxChunks' },
        { key: 'streaming.placeholderAfterMs', path: ['streaming', 'placeholderAfterMs'], kind: 'int', min: 0, label: 'streamingPlaceholder', hint: 'streamingPlaceholderHint' },
        { key: 'flow.autoNewIdleDays', path: ['flow', 'autoNewIdleDays'], kind: 'int', min: 1, label: 'flowIdleDays' },
        { key: 'flow.autoNewTurns', path: ['flow', 'autoNewTurns'], kind: 'int', min: 1, label: 'flowTurns' },
        { key: 'flow.idleDisposeMinutes', path: ['flow', 'idleDisposeMinutes'], kind: 'int', min: 1, label: 'flowDispose' },
      ] },
      { id: 'security', label: 'security', fields: [
        { key: 'security.allowlist', path: ['security', 'allowlist'], kind: 'lines', label: 'allowlist', hint: 'allowlistHint' },
        { key: 'security.approvalTimeoutMs', path: ['security', 'approvalTimeoutMs'], kind: 'int', min: 1000, label: 'approvalTimeout' },
        { key: 'security.maxApprovalsPerTurn', path: ['security', 'maxApprovalsPerTurn'], kind: 'int', min: 1, label: 'maxApprovals' },
        { key: 'security.dailyInbound', path: ['security', 'dailyInbound'], kind: 'int', min: 1, label: 'dailyInbound' },
        { key: 'security.dailyOutbound', path: ['security', 'dailyOutbound'], kind: 'int', min: 1, label: 'dailyOutbound' },
        { key: 'security.mediaMaxBytes', path: ['security', 'mediaMaxBytes'], kind: 'mib', min: 0.1, label: 'mediaMax', hint: 'mediaMaxHint' },
        { key: 'security.denyToolPrefixes', path: ['security', 'denyToolPrefixes'], kind: 'lines', label: 'denyTools', hint: 'denyToolsHint' },
      ] },
      { id: 'notify', label: 'notify', fields: [
        { key: 'notify.onTurnEnd', path: ['notify', 'onTurnEnd'], kind: 'boolean', label: 'notifyTurnEnd' },
        { key: 'notify.onError', path: ['notify', 'onError'], kind: 'boolean', label: 'notifyError' },
        { key: 'notify.quietHours', path: ['notify', 'quietHours'], kind: 'quiet', label: 'quietHours', hint: 'quietHoursHint', placeholder: 'quietHoursPlaceholder' },
      ] },
      { id: 'diagnostics', label: 'diagnostics', fields: [
        { key: 'log.level', path: ['log', 'level'], kind: 'select', options: ['debug', 'info', 'warn', 'error'], label: 'logLevel', hint: 'logLevelHint' },
      ] },
    ])

    /** Flattened fields, in page order. */
    const FIELDS = GROUPS.flatMap((group) => group.fields)

    /** @param {unknown} value @param {readonly string[]} path @returns {unknown} */
    function getPath(value, path) {
      let current = value
      for (const key of path) {
        if (current === null || typeof current !== 'object') return undefined
        current = current[key]
      }
      return current
    }

    /** @param {number} bytes @returns {number | ''} */
    function bytesToMib(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return ''
      return Math.round((bytes / MIB) * 100) / 100
    }

    /** @param {number} mib @returns {number} */
    function mibToBytes(mib) {
      return Math.round(mib * MIB)
    }

    /** @param {unknown} text @returns {string[]} */
    function splitLines(text) {
      const seen = new Set()
      const lines = []
      for (const line of String(text ?? '').split(/\r?\n/)) {
        const trimmed = line.trim()
        if (trimmed === '' || seen.has(trimmed)) continue
        seen.add(trimmed)
        lines.push(trimmed)
      }
      return lines
    }

    /** @param {unknown} left @param {unknown} right @returns {boolean} */
    function sameValue(left, right) {
      return JSON.stringify(left) === JSON.stringify(right)
    }

    /**
     * Turn a resolved Host section into the editable draft shape (strings for
     * inputs, booleans for switches). Missing fields fall back to §12 defaults.
     * @param {unknown} value - resolved settings section.
     * @returns {Record<string, unknown>}
     */
    function draftFrom(value) {
      /** @type {Record<string, unknown>} */
      const draft = {}
      for (const field of FIELDS) {
        const raw = getPath(value, field.path)
        const fallback = DEFAULTS[field.key]
        switch (field.kind) {
          case 'boolean':
            draft[field.key] = typeof raw === 'boolean' ? raw : fallback === true
            break
          case 'int':
            draft[field.key] = typeof raw === 'number' && Number.isFinite(raw) ? raw : (typeof fallback === 'number' ? fallback : '')
            break
          case 'mib':
            draft[field.key] = bytesToMib(typeof raw === 'number' ? raw : fallback)
            break
          case 'lines':
            draft[field.key] = (Array.isArray(raw) ? raw : (Array.isArray(fallback) ? fallback : [])).join('\n')
            break
          case 'select':
            draft[field.key] = typeof raw === 'string' && field.options.includes(raw)
              ? raw
              : (typeof fallback === 'string' && field.options.includes(fallback) ? fallback : field.options[0])
            break
          default:
            draft[field.key] = typeof raw === 'string' ? raw : (typeof fallback === 'string' ? fallback : '')
        }
      }
      return draft
    }

    /**
     * Validate and coerce one draft value into its wire value.
     * @param {object} field - field descriptor.
     * @param {unknown} draft - editable value.
     * @returns {{ value?: unknown, error?: string }}
     */
    function normalizeField(field, draft) {
      switch (field.kind) {
        case 'boolean':
          return { value: draft === true }
        case 'int': {
          if (draft === '' || draft === null || draft === undefined) return { error: 'requiredNumber' }
          const number = Number(draft)
          if (!Number.isInteger(number)) return { error: 'requiredNumber' }
          if (number < field.min) return { error: 'requiredNumber' }
          return { value: number }
        }
        case 'mib': {
          if (draft === '' || draft === null || draft === undefined) return { error: 'requiredNumber' }
          const number = Number(draft)
          if (!Number.isFinite(number) || number < field.min) return { error: 'requiredNumber' }
          const bytes = mibToBytes(number)
          if (!Number.isInteger(bytes) || bytes < 1) return { error: 'requiredNumber' }
          return { value: bytes }
        }
        case 'lines':
          return { value: splitLines(draft) }
        case 'select':
          return field.options.includes(draft) ? { value: draft } : { error: 'invalidSelect' }
        case 'quiet': {
          const text = String(draft ?? '').trim()
          if (text === '') return { value: undefined }
          return QUIET_HOURS.test(text) ? { value: text } : { error: 'invalidQuietHours' }
        }
        default: {
          const text = String(draft ?? '').trim()
          if (text === '') return field.optional === true ? { value: undefined } : { error: 'requiredText' }
          return { value: text }
        }
      }
    }

    /**
     * Build the ordered Host mutation for a draft, plus per-field validation
     * errors. Unchanged fields are omitted, and cleared optional fields become
     * `unset` so they re-inherit the Host composition default.
     * @param {readonly object[]} fields - field descriptors.
     * @param {Record<string, unknown>} initial - draft captured when editing started.
     * @param {Record<string, unknown>} next - current draft.
     * @returns {{ ops: object[], errors: Record<string, string> }}
     */
    function buildOps(fields, initial, next) {
      const ops = []
      const errors = {}
      for (const field of fields) {
        const normalized = normalizeField(field, next[field.key])
        if (normalized.error !== undefined) {
          errors[field.key] = normalized.error
          continue
        }
        const before = normalizeField(field, initial[field.key])
        if (before.error === undefined && sameValue(before.value, normalized.value)) continue
        ops.push(normalized.value === undefined
          ? { op: 'unset', path: [...field.path] }
          : { op: 'set', path: [...field.path], value: normalized.value })
      }
      return { ops, errors }
    }

    /** @param {string} message @returns {string} */
    function errorCopyKey(message) {
      switch (message) {
        case 'requiredNumber': return 'requiredNumber'
        case 'requiredText': return 'requiredText'
        case 'invalidQuietHours': return 'invalidQuietHours'
        case 'invalidSelect': return 'invalidSelect'
        default: return 'invalid'
      }
    }

    /**
     * One draft row: label and hint on the left, control on the right.
     * @param {{ field: object, value: unknown, disabled: boolean, error: string | undefined,
     *   onChange: (value: unknown) => void, t: Function }} props
     */
    function FieldRow({ field, value, disabled, error, onChange, t }) {
      const id = `weixin-setting-${field.key.replace(/\./g, '-')}`
      const hintId = field.hint === undefined ? undefined : `${id}-hint`
      const errorId = error === undefined ? undefined : `${id}-error`
      const describedBy = [hintId, errorId].filter(Boolean).join(' ') || undefined
      let control
      switch (field.kind) {
        case 'boolean':
          control = h('button', {
            type: 'button', role: 'switch', className: 'weixin-switch',
            'aria-checked': value === true, 'aria-label': t(field.label),
            'aria-describedby': describedBy, disabled,
            onClick: () => { onChange(value !== true) },
          }, h('span', { className: 'weixin-thumb' }))
          break
        case 'lines':
          control = h('textarea', {
            id, className: `weixin-textarea${error === undefined ? '' : ' weixin-invalid'}`,
            value: String(value ?? ''), rows: 4, spellCheck: false, disabled,
            'aria-invalid': error === undefined ? undefined : 'true',
            'aria-describedby': describedBy,
            onChange: (event) => { onChange(event.target.value) },
          })
          break
        case 'select':
          control = h('select', {
            id, className: `weixin-select${error === undefined ? '' : ' weixin-invalid'}`,
            value: String(value ?? ''), disabled,
            'aria-invalid': error === undefined ? undefined : 'true',
            'aria-describedby': describedBy,
            onChange: (event) => { onChange(event.target.value) },
          }, field.options.map((option) => h('option', { key: option, value: option }, option)))
          break
        case 'int':
        case 'mib':
          control = h('input', {
            id, type: 'number', className: `weixin-input${error === undefined ? '' : ' weixin-invalid'}`,
            value: value === '' || value === undefined ? '' : String(value),
            min: field.kind === 'mib' ? '0.1' : String(field.min),
            step: field.kind === 'mib' ? '0.1' : '1',
            inputMode: 'numeric', disabled,
            'aria-invalid': error === undefined ? undefined : 'true',
            'aria-describedby': describedBy,
            onChange: (event) => { onChange(event.target.value) },
          })
          break
        default:
          control = h('input', {
            id, type: 'text', className: `weixin-input${error === undefined ? '' : ' weixin-invalid'}`,
            value: String(value ?? ''), disabled,
            placeholder: field.placeholder === undefined ? undefined : t(field.placeholder),
            list: field.presets === true ? 'weixin-preset-options' : undefined,
            spellCheck: false,
            'aria-invalid': error === undefined ? undefined : 'true',
            'aria-describedby': describedBy,
            onChange: (event) => { onChange(event.target.value) },
          })
      }
      const label = field.kind === 'boolean'
        ? h('span', { className: 'weixin-label' }, t(field.label))
        : h('label', { className: 'weixin-label', htmlFor: id }, t(field.label))
      return h('div', { className: 'weixin-row' },
        h('div', { className: 'weixin-rowText' },
          label,
          field.hint === undefined ? null : h('p', { id: hintId, className: 'weixin-hint' }, t(field.hint))),
        h('div', { className: 'weixin-control' },
          control,
          error === undefined ? null : h('p', { id: errorId, className: 'weixin-error' }, t(errorCopyKey(error)))))
    }

    /**
     * The settings page. It renders inside the shell's content column and does
     * not own the panel, navigation, or close affordance.
     * @param {{ form: object, t: Function }} props
     */
    function SettingsPage({ form, t }) {
      const subscribe = React.useCallback((listener) => form.subscribe(listener), [form])
      const getSnapshot = React.useCallback(() => form.getSnapshot(), [form])
      const useStore = React.useSyncExternalStore === undefined ? useStoreFallback : React.useSyncExternalStore
      const snapshot = useStore(subscribe, getSnapshot)
      const [draft, setDraft] = React.useState(null)
      const [baseRevision, setBaseRevision] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)
      const [fieldErrors, setFieldErrors] = React.useState({})
      const [notice, setNotice] = React.useState(null)

      const values = React.useMemo(() => draftFrom(snapshot.value), [snapshot.value])
      const ready = snapshot.status === 'ready' && snapshot.value !== undefined
      const readOnly = snapshot.status === 'ready' && snapshot.writable === false
      const conflict = draft !== null && baseRevision !== undefined && snapshot.revision !== baseRevision
      const disabled = busy || readOnly || conflict || !ready
      const current = draft ?? values

      const change = (field, value) => {
        if (draft === null) setBaseRevision(snapshot.revision)
        setDraft({ ...(draft ?? values), [field.key]: value })
        setFieldErrors((previous) => {
          if (previous[field.key] === undefined) return previous
          const next = { ...previous }
          delete next[field.key]
          return next
        })
        setNotice(null)
      }

      const discard = () => {
        setDraft(null)
        setBaseRevision(undefined)
        setFieldErrors({})
        setNotice(null)
      }

      const save = async () => {
        if (draft === null || busy || readOnly || conflict) return
        const { ops, errors } = buildOps(FIELDS, values, draft)
        if (Object.keys(errors).length > 0) {
          setFieldErrors(errors)
          setNotice({ kind: 'error', message: t('invalid') })
          return
        }
        if (ops.length === 0) {
          discard()
          setNotice({ kind: 'success', message: t('noChanges') })
          return
        }
        setBusy(true)
        setNotice(null)
        try {
          const accepted = await form.mutate(ops, baseRevision)
          if (accepted) {
            setDraft(null)
            setBaseRevision(undefined)
            setFieldErrors({})
            setNotice({ kind: 'success', message: t('saved') })
          } else {
            setDraft(null)
            setBaseRevision(undefined)
            setFieldErrors({})
            setNotice({ kind: 'error', message: t('saveFailed') })
          }
        } catch {
          setNotice({ kind: 'error', message: t('saveError') })
        } finally {
          setBusy(false)
        }
      }

      const reload = () => {
        setDraft(null)
        setBaseRevision(undefined)
        setFieldErrors({})
        setNotice(null)
      }

      const children = []
      children.push(h('style', { key: 'styles' }, PAGE_CSS))
      children.push(h('h2', { key: 'title', className: 'weixin-title' }, t('title')))

      if (!ready) {
        children.push(h('p', { key: 'status', className: 'weixin-status' },
          snapshot.status === 'unavailable' ? t('unavailable') : t('loading')))
        return h('div', { className: 'weixin-page' }, children)
      }

      if (readOnly) children.push(h('p', { key: 'readonly', className: 'weixin-warn', role: 'status' }, t('readOnly')))
      if (conflict) {
        children.push(h('div', { key: 'conflict', className: 'weixin-conflict', role: 'alert' },
          h('span', null, t('conflict')),
          h('button', { type: 'button', className: 'weixin-button', onClick: reload }, t('reload'))))
      }
      if (notice !== null) {
        children.push(h('p', {
          key: 'notice',
          className: notice.kind === 'error' ? 'weixin-notice weixin-noticeError' : 'weixin-notice weixin-noticeSuccess',
          role: notice.kind === 'error' ? 'alert' : 'status',
        }, notice.message))
      }

      for (const group of GROUPS) {
        const rows = group.fields.map((field) => h(FieldRow, {
          key: field.key,
          field,
          value: current[field.key],
          disabled,
          error: fieldErrors[field.key],
          onChange: (value) => { change(field, value) },
          t,
        }))
        if (group.id === 'diagnostics') {
          rows.push(h('div', { key: 'connection-note', className: 'weixin-row weixin-rowStatic' },
            h('div', { className: 'weixin-rowText' },
              h('p', { className: 'weixin-note' }, t('diagnosticsNote')),
              h('p', { className: 'weixin-hint' }, t('diagnosticsFallback')))))
        }
        children.push(h('section', { key: group.id, className: 'weixin-group' },
          h('h3', { className: 'weixin-groupTitle' }, t(group.label)),
          h('div', { className: 'weixin-card' }, rows)))
      }

      children.push(h('datalist', { key: 'presets', id: 'weixin-preset-options' },
        ['standard', 'ptc', 'minimal', 'cordis'].map((preset) => h('option', { key: preset, value: preset }))))

      children.push(h('div', { key: 'actions', className: 'weixin-actions' },
        h('button', {
          type: 'button', className: 'weixin-button', disabled: disabled || draft === null,
          onClick: discard,
        }, t('discard')),
        h('button', {
          type: 'button', className: 'weixin-button weixin-buttonPrimary', disabled: disabled || draft === null,
          onClick: () => { void save() },
        }, busy ? t('saving') : t('save'))))

      return h('div', { className: 'weixin-page' }, children)
    }

    /** React <18 fallback for the settings store subscription. */
    function useStoreFallback(subscribe, getSnapshot) {
      const [snapshot, setSnapshot] = React.useState(getSnapshot)
      React.useEffect(() => {
        setSnapshot(getSnapshot)
        return subscribe(() => { setSnapshot(getSnapshot) })
      }, [subscribe, getSnapshot])
      return snapshot
    }

    /** Navigation icon; the shell supplies the decorative wrapper. */
    function WeixinIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        'aria-hidden': true, focusable: false,
      },
      h('path', {
        d: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H9l-4 3.6V5.5Z',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round',
      }),
      h('path', {
        d: 'M8 8.5h8M8 11.5h5',
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round',
      }))
    }

    /** Component-local styles; unmounting the page removes them. */
    const PAGE_CSS = `
.weixin-page { display: flex; flex-direction: column; gap: 24px; width: 100%; min-width: 0; padding: 8px 0; color: var(--dsw-alias-label-primary); container-type: inline-size; }
.weixin-title { margin: 0; font-size: 18px; line-height: 28px; font-weight: 500; }
.weixin-status { margin: 0; font-size: 13px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.weixin-group { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.weixin-groupTitle { margin: 0; font-size: 13px; line-height: 22px; font-weight: 500; }
.weixin-card { min-width: 0; padding: 0 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); }
.weixin-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 48px; padding: 12px 0; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.weixin-card > .weixin-row:first-child { border-top: none; }
.weixin-rowStatic { justify-content: flex-start; }
.weixin-rowText { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.weixin-label { font-size: 13px; font-weight: 500; line-height: 1.5; }
.weixin-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.weixin-note { margin: 0; font-size: 13px; line-height: 1.5; }
.weixin-control { flex: 0 0 260px; display: flex; flex-direction: column; align-items: stretch; gap: 4px; min-width: 0; }
.weixin-input, .weixin-select, .weixin-textarea { box-sizing: border-box; width: 100%; min-width: 0; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; }
.weixin-input, .weixin-select { height: 32px; padding: 0 10px; }
.weixin-textarea { min-height: 84px; padding: 8px 10px; line-height: 1.5; resize: vertical; }
.weixin-select { cursor: pointer; }
.weixin-input:focus-visible, .weixin-select:focus-visible, .weixin-textarea:focus-visible { outline: none; border-color: var(--dsw-alias-state-business-primary); }
.weixin-input:disabled, .weixin-select:disabled, .weixin-textarea:disabled { opacity: 0.6; cursor: default; }
.weixin-invalid { border-color: var(--dsw-alias-state-error-primary); }
.weixin-error { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-error-primary); }
.weixin-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; align-self: flex-end; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }
.weixin-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.weixin-switch:disabled { cursor: default; opacity: 0.5; }
.weixin-switch:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 2px; }
.weixin-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
.weixin-switch[aria-checked='false'] .weixin-thumb { background: var(--dsw-alias-switch-thumb); }
.weixin-switch[aria-checked='true'] .weixin-thumb { transform: translateX(16px); }
.weixin-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.weixin-button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; height: 30px; padding: 0 14px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; cursor: pointer; }
.weixin-button:disabled { cursor: not-allowed; opacity: 0.4; }
.weixin-buttonPrimary { border-color: transparent; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
@media (hover: hover) {
  .weixin-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
  .weixin-buttonPrimary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
}
.weixin-notice { margin: 0; padding: 8px 12px; border-radius: var(--dsw-radius-md); font-size: 12px; line-height: 1.5; background: var(--dsw-alias-bg-module-platform); }
.weixin-noticeError { color: var(--dsw-alias-state-error-primary); }
.weixin-noticeSuccess { color: var(--dsw-alias-state-success-primary); }
.weixin-warn { margin: 0; padding: 8px 12px; border-radius: var(--dsw-radius-md); font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-module-platform); }
.weixin-conflict { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 12px; border-radius: var(--dsw-radius-md); font-size: 12px; line-height: 1.5; color: var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-module-platform); }
@container (max-width: 540px) {
  .weixin-row { flex-direction: column; gap: 8px; }
  .weixin-control { flex: none; width: 100%; }
  .weixin-switch { align-self: flex-start; }
}
`

    return {
      inject: ['slots', 'locale', 'configForms'],
      /**
       * Register the settings page and its navigation icon.
       * @param {object} ctx - browser plugin context.
       */
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-weixin: settings dictionaries')
        const form = ctx.configForms.get(ENTRY)
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: ENTRY, order: SECTION_ORDER,
          label: () => t('title'), locale: NS,
        }, (props) => h(SettingsPage, { ...props, form })))
        ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon', id: ENTRY,
        }, WeixinIcon))
      },
      __test__: {
        NS, ENTRY, FIELDS, GROUPS, DEFAULTS, zh, en,
        draftFrom, buildOps, normalizeField, getPath, bytesToMib, mibToBytes, splitLines,
      },
    }
  },
})
