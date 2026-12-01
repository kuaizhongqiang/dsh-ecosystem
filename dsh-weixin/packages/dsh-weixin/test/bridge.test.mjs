import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_VISIBLE_TOOL_PROGRESS,
  SessionBridge,
  normalizePeer,
  peerKey,
  formatInboundBody,
  sessionIdFor,
  toolResultStatus,
} from '../src/bridge/index.mjs'
import { DEFAULT_PRESET_ID } from '../src/preset.mjs'
import { FakeAgent, FakeContext, collectEvents, makeTempDir, removeTempDir } from './bridge-helpers.mjs'

const PEER = 'acct-1:o9cq...@im.wechat'

function fakeTimers() {
  return {
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  }
}

async function makeBridge(t, options = {}) {
  const dir = options.dir ?? (await makeTempDir())
  const ctx = options.ctx ?? new FakeContext()
  const bridge = new SessionBridge({
    ctx,
    stateFile: options.stateFile ?? join(dir, 'weixin', 'state.json'),
    cwd: options.cwd ?? join(dir, 'workspace'),
    presetId: options.presetId ?? DEFAULT_PRESET_ID,
    now: options.now,
    ...fakeTimers(),
    ...(options.timers ?? {}),
    ...(options.log ? { log: options.log } : {}),
    ...(options.sessionIdFactory ? { sessionIdFactory: options.sessionIdFactory } : {}),
    ...(options.runIdFactory ? { runIdFactory: options.runIdFactory } : {}),
    ...(options.agentOptions ? { agentOptions: options.agentOptions } : {}),
  })
  t.after(async () => {
    await bridge.close()
    if (options.dir === undefined) await removeTempDir(dir)
  })
  return { bridge, ctx, dir }
}

function streamStart(agent, ctx, turn, step = 1, attemptId = 'a1') {
  ctx.emitStream(agent, { type: 'start', attemptId, revision: 1, turn, step })
}

function streamText(agent, ctx, text, attemptId = 'a1') {
  ctx.emitStream(agent, {
    type: 'chunk',
    attemptId,
    revision: 1,
    index: 2,
    time: 1,
    chunk: { type: 'text-delta', index: 0, text },
  })
}

function streamEnd(agent, ctx, walk = [], attemptId = 'a1') {
  ctx.emitStream(agent, {
    type: 'end',
    attemptId,
    revision: 1,
    index: walk.length,
    outcome: { kind: 'committed', eventType: 'assistant/message', seq: 9 },
  })
}

test('session ids are deterministic per peer generation', () => {
  assert.equal(sessionIdFor(PEER, 0), sessionIdFor(PEER, 0))
  assert.notEqual(sessionIdFor(PEER, 0), sessionIdFor(PEER, 1))
  assert.match(sessionIdFor(PEER, 0), /^wx-[0-9a-f]{32}$/)
  assert.throws(() => sessionIdFor(''), /peer key/)
})

test('peer helpers accept a key or an identity pair', () => {
  assert.equal(peerKey('a', 'b'), 'a:b')
  assert.equal(normalizePeer('a:b'), 'a:b')
  assert.equal(normalizePeer({ accountId: 'a', peerUserId: 'b' }), 'a:b')
  assert.equal(normalizePeer({ key: 'a:b' }), 'a:b')
  assert.throws(() => peerKey('', 'b'), /accountId/)
  assert.throws(() => normalizePeer({}), /peer/)
})

test('tool result status maps to the type-12 vocabulary', () => {
  assert.equal(toolResultStatus({ message: { isError: false } }), 'completed')
  assert.equal(toolResultStatus({ message: { isError: true } }), 'failed')
  assert.equal(
    toolResultStatus({ message: { isError: true }, error: { code: 'tool/blocked' } }),
    'blocked',
  )
  assert.equal(toolResultStatus({}), 'unknown')
})

test('first message creates a session, mounts the preset, and persists mapping only', async (t) => {
  const { bridge, ctx, dir } = await makeBridge(t)
  const events = collectEvents(bridge, ['session-opened', 'message-delivered'])

  const result = await bridge.deliver(PEER, { text: '你好', messageId: 'm1' })
  const expectedSession = sessionIdFor(PEER, 0)
  assert.equal(result.sessionId, expectedSession)
  assert.equal(result.messageId, 'm1')
  assert.equal(ctx.createCalls.length, 1)
  assert.equal(ctx.createCalls[0].sessionId, expectedSession)
  assert.deepEqual(ctx.createCalls[0].meta, {
    cwd: join(dir, 'workspace'),
    agentPreset: 'standard',
  })
  assert.deepEqual(ctx.mounts, [{ agentCtx: { scope: expectedSession }, presetId: 'standard' }])

  const live = ctx.liveAgents.get(expectedSession)
  assert.equal(live.followups.length, 1)
  assert.equal(live.followups[0].role, 'user')
  assert.equal(live.followups[0].id, 'm1')
  assert.deepEqual(live.followups[0].content, [{ type: 'text', text: '你好' }])
  assert.deepEqual(live.followups[0].source, { kind: 'user' })

  await bridge.state(PEER).then((state) => {
    assert.equal(state.sessionId, expectedSession)
    assert.equal(state.generation, 0)
    assert.equal(state.presetId, 'standard')
    assert.equal(state.cwd, join(dir, 'workspace'))
    assert.equal(state.turns, 0)
  })
  assert.deepEqual(events.map((event) => event.name), ['session-opened', 'message-delivered'])
})

test('deliverInbound appends saved media paths for the model (v1)', async (t) => {
  const { bridge, ctx } = await makeBridge(t)
  await bridge.deliverInbound({
    id: 'inbound-1',
    accountId: 'acct-1',
    fromUserId: 'peer@im.wechat',
    body: '正文 [图片] [文件]',
    text: '正文',
    items: [
      { kind: 'text', text: '正文' },
      { kind: 'image', path: '/home/u/.dsh/weixin/media/acct/2026-12-01/m1-1.png' },
      { kind: 'file', path: '/home/u/.dsh/weixin/media/acct/2026-12-01/m1-2.pdf', name: 'report.pdf' },
      { kind: 'image', error: 'MEDIA_DOWNLOAD_FAILED' },
    ],
  })
  const live = [...ctx.liveAgents.values()][0]
  assert.equal(live.followups[0].id, 'inbound-1')
  assert.equal(
    live.followups[0].content[0].text,
    [
      '正文 [图片] [文件]',
      '[图片] 已保存：/home/u/.dsh/weixin/media/acct/2026-12-01/m1-1.png',
      '[文件] report.pdf 已保存：/home/u/.dsh/weixin/media/acct/2026-12-01/m1-2.pdf',
    ].join('\n'),
  )
})

test('formatInboundBody keeps text-only messages unchanged', () => {
  assert.equal(formatInboundBody({ body: 'hi', items: [{ kind: 'text', text: 'hi' }] }), 'hi')
  assert.equal(formatInboundBody({ text: 'fallback' }), 'fallback')
  assert.equal(formatInboundBody({}), '')
})

test('restart resumes the mapped session with its recorded preset', async (t) => {
  const dir = await makeTempDir()
  const ctx = new FakeContext()
  const first = await makeBridge(t, { dir, ctx })
  const created = await first.bridge.deliver(PEER, { text: 'one' })
  // The session switched preset while blank; resume must keep that value.
  ctx.sessions.get(created.sessionId).presetId = 'minimal'
  await first.bridge.close()

  const second = new SessionBridge({
    ctx,
    stateFile: join(dir, 'weixin', 'state.json'),
    cwd: join(dir, 'workspace'),
    presetId: 'standard',
    ...fakeTimers(),
  })
  t.after(async () => {
    await second.close()
    await removeTempDir(dir)
  })
  const events = collectEvents(second, ['session-opened'])
  const resumed = await second.deliver(PEER, { text: 'two' })

  assert.equal(resumed.sessionId, created.sessionId)
  assert.equal(ctx.createCalls.length, 1)
  assert.equal(ctx.resumeCalls.length, 1)
  assert.equal(ctx.resumeCalls[0].resumeSessionId, created.sessionId)
  assert.equal(ctx.mounts.at(-1).presetId, 'minimal')
  // The session keeps its recorded preset, but the peer's choice for the *next*
  // session is not rewritten by a resume (issue #93).
  assert.equal((await second.state(PEER)).sessionPreset, 'minimal')
  assert.equal((await second.state(PEER)).presetId, 'standard')
  assert.deepEqual(events.map((event) => event.payload), [
    {
      peer: PEER,
      sessionId: created.sessionId,
      resumed: true,
      presetId: 'minimal',
    },
  ])
})

test('a failed resume creates the next generation and reports it', async (t) => {
  const dir = await makeTempDir()
  const ctx = new FakeContext()
  const first = await makeBridge(t, { dir, ctx })
  const created = await first.bridge.deliver(PEER, { text: 'one' })
  ctx.sessions.get(created.sessionId).presetId = 'minimal'
  await first.bridge.close()

  const second = new SessionBridge({
    ctx,
    stateFile: join(dir, 'weixin', 'state.json'),
    cwd: join(dir, 'workspace'),
    presetId: 'standard',
    ...fakeTimers(),
  })
  t.after(async () => {
    await second.close()
    await removeTempDir(dir)
  })
  const events = collectEvents(second, ['session-recreated', 'session-opened'])
  const failure = Object.assign(new Error('session file is gone'), {
    name: 'SessionPersistenceNotFoundError',
  })
  ctx.failResume = failure

  const recreated = await second.deliver(PEER, { text: 'two' })
  const expected = sessionIdFor(PEER, 1)
  assert.equal(recreated.sessionId, expected)
  assert.notEqual(recreated.sessionId, created.sessionId)
  assert.equal(ctx.createCalls.at(-1).sessionId, expected)
  assert.equal(ctx.mounts.at(-1).presetId, 'standard')
  const state = await second.state(PEER)
  assert.equal(state.generation, 1)
  assert.equal(state.sessionId, expected)
  assert.deepEqual(events[0], {
    name: 'session-recreated',
    payload: {
      peer: PEER,
      oldSessionId: created.sessionId,
      newSessionId: expected,
      reason: 'session file is gone',
    },
  })
})

test('concurrent messages for the same peer are serialized', async (t) => {
  const { bridge, ctx } = await makeBridge(t)
  ctx.createDelay = 20
  const [a, b] = await Promise.all([
    bridge.deliver(PEER, { text: 'first' }),
    bridge.deliver(PEER, { text: 'second' }),
  ])
  assert.equal(a.sessionId, b.sessionId)
  assert.equal(ctx.createCalls.length, 1)
  const live = [...ctx.liveAgents.values()][0]
  assert.deepEqual(
    live.followups.map((message) => message.content[0].text),
    ['first', 'second'],
  )
})

test('/stop cancels with a user cause and reports whether an agent was live', async (t) => {
  const { bridge, ctx } = await makeBridge(t)
  assert.equal(await bridge.stop(PEER), false)
  await bridge.deliver(PEER, { text: 'work' })
  const live = [...ctx.liveAgents.values()][0]
  assert.equal(live.status, 'running')
  assert.equal(await bridge.stop(PEER), true)
  assert.deepEqual(live.cancels, [{ cause: { kind: 'user' }, options: undefined }])
  assert.equal(live.status, 'idle')
})

test('idle reaping disposes the agent but keeps the session mapping', async (t) => {
  let now = 1_000_000
  const { bridge, ctx } = await makeBridge(t, { now: () => now })
  await bridge.deliver(PEER, { text: 'one' })
  const sessionId = sessionIdFor(PEER, 0)
  const agent = ctx.liveAgents.get(sessionId)
  assert.equal(agent.status, 'running')
  now += DEFAULT_IDLE_TIMEOUT_MS + 1
  assert.deepEqual(await bridge.sweepIdle(), [])
  agent.finishTurn()
  now += DEFAULT_IDLE_TIMEOUT_MS + 1
  assert.deepEqual(await bridge.sweepIdle(), [PEER])
  assert.equal(agent.disposed, true)
  assert.equal(ctx.liveAgents.has(sessionId), false)
  assert.equal((await bridge.state(PEER))?.sessionId, sessionId)

  await bridge.deliver(PEER, { text: 'two' })
  assert.equal(ctx.resumeCalls.length, 1)
  assert.equal(ctx.resumeCalls[0].resumeSessionId, sessionId)
})

test('assistant stream aggregates text deltas and ignores reasoning', async (t) => {
  const { bridge, ctx } = await makeBridge(t, {
    runIdFactory: () => 'run-fixed',
  })
  const events = collectEvents(bridge, [
    'turn-start',
    'assistant-start',
    'assistant-delta',
    'assistant-end',
    'turn-end',
    'turn-idle',
  ])
  await bridge.deliver(PEER, { text: 'q' })
  const agent = [...ctx.liveAgents.values()][0]
  ctx.emitSession(agent, { type: 'turn/start', data: { turn: 1 } })
  streamStart(agent, ctx, 1)
  streamText(agent, ctx, '你')
  ctx.emitStream(agent, {
    type: 'chunk',
    attemptId: 'a1',
    revision: 1,
    index: 3,
    time: 2,
    chunk: { type: 'reasoning-delta', index: 1, text: '思考内容' },
  })
  streamText(agent, ctx, '好')
  streamEnd(agent, ctx)
  ctx.emitSession(agent, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(events[0].name, 'turn-start')
  assert.equal(events.filter((event) => event.name === 'assistant-start').length, 1)
  const deltas = events.filter((event) => event.name === 'assistant-delta')
  assert.deepEqual(deltas.map((event) => event.payload.text), ['你', '好'])
  assert.deepEqual(deltas.map((event) => event.payload.fullText), ['你', '你好'])
  const ended = events.find((event) => event.name === 'assistant-end')
  assert.equal(ended.payload.text, '你好')
  assert.equal(ended.payload.outcome.kind, 'committed')
  const turnEnd = events.find((event) => event.name === 'turn-end')
  assert.equal(turnEnd.payload.reason.kind, 'completed')
  assert.equal(events.at(-1).name, 'turn-idle')
  for (const event of events) {
    if (['turn-start', 'assistant-start', 'assistant-delta', 'assistant-end', 'turn-end', 'turn-idle'].includes(event.name)) {
      assert.equal(event.payload.runId, 'run-fixed')
    }
  }
})

test('several assistant streams in one turn share the turn runId', async (t) => {
  let next = 0
  const { bridge, ctx } = await makeBridge(t, {
    runIdFactory: () => `run-${++next}`,
  })
  const events = collectEvents(bridge, ['turn-start', 'assistant-start', 'assistant-end'])
  await bridge.deliver(PEER, { text: 'q' })
  const agent = [...ctx.liveAgents.values()][0]
  ctx.emitSession(agent, { type: 'turn/start', data: { turn: 1 } })
  streamStart(agent, ctx, 1, 1, 'a1')
  streamText(agent, ctx, 'first', 'a1')
  streamEnd(agent, ctx, [], 'a1')
  ctx.emitSession(agent, {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' },
  })
  ctx.emitSession(agent, {
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: false } },
  })
  streamStart(agent, ctx, 1, 2, 'a2')
  streamText(agent, ctx, 'second', 'a2')
  streamEnd(agent, ctx, [], 'a2')

  const turnStarts = events.filter((event) => event.name === 'turn-start')
  assert.equal(turnStarts.length, 1)
  const starts = events.filter((event) => event.name === 'assistant-start')
  assert.deepEqual(starts.map((event) => event.payload.runId), ['run-1', 'run-1'])
  const ends = events.filter((event) => event.name === 'assistant-end')
  assert.deepEqual(ends.map((event) => event.payload.text), ['first', 'second'])
})

test('tool progress shows at most three tools and overflows once per new tool', async (t) => {
  const { bridge, ctx } = await makeBridge(t, { runIdFactory: () => 'run-tools' })
  const events = collectEvents(bridge, ['tool-progress', 'tool-overflow'])
  await bridge.deliver(PEER, { text: 'q' })
  const agent = [...ctx.liveAgents.values()][0]
  ctx.emitSession(agent, { type: 'turn/start', data: { turn: 1 } })
  for (const [index, name] of ['bash', 'read', 'write', 'search', 'web'].entries()) {
    ctx.emitSession(agent, {
      type: 'tool/call',
      data: { turn: 1, step: 1, callId: `c${index}`, name, arguments: '{}' },
    })
  }
  assert.equal(MAX_VISIBLE_TOOL_PROGRESS, 3)
  const starts = events.filter(
    (event) => event.name === 'tool-progress' && event.payload.phase === 'start',
  )
  assert.deepEqual(starts.map((event) => event.payload.toolName), ['bash', 'read', 'write'])
  assert.deepEqual(starts.map((event) => event.payload.sequence), [0, 1, 2])
  assert.deepEqual(starts.map((event) => event.payload.runId), ['run-tools', 'run-tools', 'run-tools'])
  const overflow = events.filter((event) => event.name === 'tool-overflow')
  assert.deepEqual(overflow.map((event) => event.payload.count), [1])
  assert.equal(overflow[0].payload.text, '仍在执行…')

  events.length = 0
  const results = [
    { callId: 'c0', isError: false },
    { callId: 'c1', isError: true },
    { callId: 'c2', isError: true, error: { code: 'tool/blocked' } },
    { callId: 'c3', isError: false },
  ]
  for (const result of results) {
    ctx.emitSession(agent, {
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: result.callId, isError: result.isError },
        ...(result.error ? { error: result.error } : {}),
      },
    })
  }
  const ends = events.filter((event) => event.name === 'tool-progress')
  assert.deepEqual(ends.map((event) => event.payload.status), [
    'completed',
    'failed',
    'blocked',
  ])
  assert.deepEqual(ends.map((event) => event.payload.phase), ['end', 'end', 'end'])
})

test('tool-call-delta supplies the tool name when tool/call omits it', async (t) => {
  const { bridge, ctx } = await makeBridge(t, { runIdFactory: () => 'run-early' })
  const events = collectEvents(bridge, ['tool-progress'])
  await bridge.deliver(PEER, { text: 'q' })
  const agent = [...ctx.liveAgents.values()][0]
  ctx.emitSession(agent, { type: 'turn/start', data: { turn: 1 } })
  streamStart(agent, ctx, 1)
  ctx.emitStream(agent, {
    type: 'chunk',
    attemptId: 'a1',
    revision: 1,
    index: 4,
    time: 3,
    chunk: { type: 'tool-call-delta', index: 1, id: 'c1', name: 'bash', argumentsDelta: '' },
  })
  ctx.emitSession(agent, {
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'c1', name: '', arguments: '{}' },
  })
  assert.equal(events.length, 1)
  assert.equal(events[0].payload.toolName, 'bash')
  assert.equal(events[0].payload.runId, 'run-early')
})

test('turn bookkeeping persists turns and last activity', async (t) => {
  let now = 5000
  const { bridge, ctx } = await makeBridge(t, { now: () => now })
  await bridge.deliver(PEER, { text: 'q' })
  const agent = [...ctx.liveAgents.values()][0]
  ctx.emitSession(agent, { type: 'turn/start', data: { turn: 1 } })
  ctx.emitSession(agent, {
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  await bridge.state(PEER).then((state) => {
    assert.equal(state.turns, 1)
    assert.equal(state.lastActiveAt, now)
  })
})

test('close disposes owned agents but leaves a shared live agent alone', async (t) => {
  const ctx = new FakeContext()
  const dir = await makeTempDir()
  const stateFile = join(dir, 'state.json')
  const cwd = join(dir, 'workspace')
  const owned = new SessionBridge({ ctx, stateFile, cwd, ...fakeTimers() })
  await owned.deliver(PEER, { text: 'mine' })
  const ownAgent = [...ctx.liveAgents.values()][0]
  await owned.close()
  assert.equal(ownAgent.disposed, true)

  // Another client (e.g. the Web GUI) already opened the mapped session.
  const sharedSession = 'wx-shared'
  ctx.sessions.set(sharedSession, { presetId: 'standard', cwd, events: [] })
  const sharedAgent = new FakeAgent(ctx, sharedSession, cwd)
  ctx.liveAgents.set(sharedSession, sharedAgent)
  // Seed the mapping directly through the bridge's state-file contract.
  const { PeerStateStore } = await import('../src/bridge/state.mjs')
  const seedStore = new PeerStateStore({ file: stateFile })
  await seedStore.set('other:peer', {
    sessionId: sharedSession,
    generation: 0,
    presetId: 'standard',
    cwd,
  })

  const bridge = new SessionBridge({ ctx, stateFile, cwd, ...fakeTimers() })
  t.after(async () => {
    await bridge.close()
    await removeTempDir(dir)
  })
  await bridge.deliver('other:peer', { text: 'shared' })
  const created = ctx.createCalls.filter((call) => call.sessionId === sharedSession)
  assert.equal(created.length, 0)
  assert.equal(sharedAgent.followups.length, 1)
  await bridge.close()
  assert.equal(sharedAgent.disposed, false)
})

test('invalid inputs are rejected before touching the agent', async (t) => {
  const { bridge, ctx } = await makeBridge(t)
  await assert.rejects(() => bridge.deliver(PEER, {}), /non-empty text/)
  await assert.rejects(() => bridge.deliver({}, { text: 'x' }), /peer/)
  assert.equal(ctx.createCalls.length, 0)
  assert.throws(
    () => new SessionBridge({ ctx, agentOptions: { provider: 'x' }, ...fakeTimers() }),
    /provider and model/,
  )
})
