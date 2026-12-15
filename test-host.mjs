/*
 * Host-side tests for dsh-session-manager: `node test-host.mjs`
 *
 * Pure Node, no dependencies. Drives the Cordis plugin through a fake context:
 * event observers, the three authenticated read-only routes, permission
 * derivation, preset fallbacks, live reasoning accumulation and ended-session
 * retention.
 */
import { apply, derivePermissionName } from './index.js'

let failed = 0
function check(name, ok, detail) {
  if (!ok) failed += 1
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (detail === undefined ? '' : '  ' + detail))
}
function same(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected)
}
function includes(text, part) {
  return typeof text === 'string' && text.includes(part)
}

check('derives workspace-write from sandbox + ask', derivePermissionName('workspace-write', 'ask') === 'workspace-write')
check('derives read-only from sandbox + ask', derivePermissionName('read-only', 'ask') === 'read-only')
check('derives danger-full-access from sandbox + never', derivePermissionName('danger-full-access', 'never') === 'danger-full-access')
check('unknown combinations become custom', derivePermissionName('workspace-write', 'never') === 'custom')

function makeContext(services = {}) {
  const state = {
    routes: new Map(),
    handlers: new Map(),
    effects: [],
    warnings: [],
  }
  const ctx = {
    effect(fn, label) {
      const off = fn()
      if (typeof off === 'function') state.effects.push(off)
      return off
    },
    on(event, handler) {
      if (!state.handlers.has(event)) state.handlers.set(event, new Set())
      state.handlers.get(event).add(handler)
      return () => state.handlers.get(event).delete(handler)
    },
    get(name) {
      return services[name]
    },
    connection: {
      fetch: {
        register(spec) {
          state.routes.set(spec.path, spec)
          return () => state.routes.delete(spec.path)
        },
      },
    },
    logger: {
      warn(message) {
        state.warnings.push(message)
      },
    },
  }
  state.emit = (event, ...args) => {
    for (const handler of Array.from(state.handlers.get(event) || [])) handler(...args)
  }
  state.getRoute = path => state.routes.get(path)
  state.call = async (path, query = '') => {
    const spec = state.routes.get(path)
    if (!spec) throw new Error('route not registered: ' + path)
    const response = await spec.fetch(new Request('http://127.0.0.1' + path + query))
    return response.json()
  }
  return { ctx, state }
}

{
  const { ctx, state } = makeContext()
  let threw = false
  try {
    apply(ctx, {})
  } catch (error) {
    threw = true
    console.log('  minimal apply threw: ' + error)
  }
  check('apply boots with a minimal context', threw === false)
  check('registers three read-only routes',
    state.getRoute('/api/session-manager/sessions') !== undefined
      && state.getRoute('/api/session-manager/session') !== undefined
      && state.getRoute('/api/session-manager/preset') !== undefined)
  const empty = await state.call('/api/session-manager/sessions')
  check('empty host answers ok with no live sessions', empty.ok === true && same(empty.sessions, []) && empty.counts.live === 0)
  const missing = await state.call('/api/session-manager/session')
  check('missing session id is rejected', missing.ok === false && missing.error === 'missing session id')
  const missingPreset = await state.call('/api/session-manager/preset')
  check('missing preset name is rejected', missingPreset.ok === false && missingPreset.error === 'missing preset name')
  for (const off of state.effects) off()
}

{
  const sessionOne = {
    id: 'session-one',
    header: {
      cwd: '/home/user/project',
      createdAt: 1000,
      agentPreset: 'demo',
    },
    snapshotEvents() {
      return []
    },
  }
  const sessionTwo = {
    id: 'session-two',
    header: {
      cwd: '/home/user/other',
      createdAt: 900,
      agentPreset: 'missing-preset',
      parentSession: 'session-one',
      origin: 'subagent',
      delegationDepth: 1,
    },
    snapshotEvents() {
      return []
    },
  }
  const checkpoints = new Map([
    [sessionOne, {
      title: { val: 'Demo session' },
      approvalState: { val: { policy: 'ask' } },
      workingDirectory: { val: '/home/user/project' },
      modelSelection: { val: { lastUsed: { provider: 'demo-provider', model: 'demo-model', reasoningEffort: 'high' } } },
      tokenUsage: { val: { totals: { uncachedInputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 0 } } },
      contextPressure: { val: 0.25 },
      sessionStats: { val: { turns: 2 } },
      sessionListMetadata: { val: { blank: false } },
    }],
    [sessionTwo, {
      title: { val: '' },
      approvalState: { val: { policy: 'ask' } },
      workingDirectory: { val: '/home/user/other' },
      sandboxMode: { val: null },
      sessionListMetadata: { val: { blank: true } },
    }],
  ])
  const agentOne = {
    id: 'session-one',
    status: 'running',
    session: sessionOne,
    model: {
      current() {
        return { provider: 'demo', model: 'demo-large', reasoningEffort: 'medium' }
      },
    },
  }
  const agentTwo = {
    id: 'session-two',
    status: 'idle',
    session: sessionTwo,
    model: {
      current() {
        return null
      },
    },
  }
  let liveAgents = [agentOne, agentTwo]
  const services = {
    agents: { list: () => liveAgents },
    sessionProjections: { checkpoint: session => checkpoints.get(session) || null },
    agentPresets: {
      presetForSession: session => session.header.agentPreset,
      list: async () => [{ id: 'demo', name: 'Demo preset', description: 'A preset for tests' }],
      readDocument: async name => ({ content: 'document for ' + name }),
    },
    sandboxPolicy: {
      resolve: ({ session }) => ({
        mode: session === sessionOne ? 'workspace-write' : 'read-only',
        workspaceRoot: session.header.cwd,
        additionalWritableRoots: session === sessionOne ? ['/tmp/extra'] : [],
      }),
    },
    approval: { config: { policy: 'ask' } },
  }

  const { ctx, state } = makeContext(services)
  apply(ctx, {})
  state.emit('agent/created', { agent: agentOne })

  state.emit('session/event', sessionOne, { type: 'turn/start', data: { turn: 1 }, time: 1000 })
  state.emit('session/event', sessionOne, { type: 'step/start', data: { turn: 1, step: 1 }, time: 1100 })
  state.emit('session/event', sessionOne, { type: 'tool/call', data: { name: 'read_file', arguments: '{"path":"/tmp/demo.txt"}' }, time: 1200 })
  state.emit('session/event', sessionOne, { type: 'tool/result', data: {}, time: 1300 })
  state.emit('session/event', sessionOne, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello world' }] }, time: 1400 })
  state.emit('session/event', sessionOne, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: 'reasoning text' }, { type: 'text', text: 'answer text' }] } },
    time: 1500,
  })
  state.emit('session/event', sessionOne, { type: 'turn/end', data: { turn: 1 }, time: 1600 })

  const list = await state.call('/api/session-manager/sessions')
  check('list reports both live sessions', list.ok === true && list.sessions.length === 2)
  check('counts match the fixture', same(list.counts, { live: 2, running: 1, idle: 1, subagents: 1, blank: 1, presets: 2 }))
  const one = list.sessions.find(row => row.id === 'session-one')
  const two = list.sessions.find(row => row.id === 'session-two')
  check('session title and workspace come from the projection', one.title === 'Demo session' && one.cwd === '/home/user/project')
  check('known preset metadata is resolved', one.preset.available === true && one.preset.name === 'Demo preset')
  check('unknown preset is reported unavailable', two.preset.id === 'missing-preset' && two.preset.available === false)
  check('permission is derived when permissionPresets is absent',
    one.permission.preset === 'workspace-write' && one.permission.source === 'derived'
      && one.permission.sandbox === 'workspace-write' && one.permission.approvalPolicy === 'ask')
  check('extra writable roots and workspace root are exposed',
    same(one.permission.additionalWritableRoots, ['/tmp/extra']) && one.permission.workspaceRoot === '/home/user/project')
  check('live model route wins when the agent provides one',
    same(one.model, { provider: 'demo', model: 'demo-large', reasoningEffort: 'medium' }))
  check('checkpoint model route is the fallback', two.model === null)
  check('list previews reasoning without leaking the full text', includes(one.thinking.preview, 'reasoning text') && one.thinking.current === '')
  check('subagent fields are exposed', two.subagent === null && two.parentSessionId === 'session-one' && two.delegationDepth === 1)
  check('blank session is flagged', two.blank === true)
  check('subagent preset falls back to the directory name for display', two.displayTitle === 'other')

  const detail = await state.call('/api/session-manager/session', '?id=session-one')
  check('detail route returns the session', detail.ok === true && detail.session.id === 'session-one')
  check('detail includes full reasoning history',
    detail.session.lastUserText === 'hello world' && detail.session.lastAnswer === 'answer text'
      && detail.session.history.length === 1 && detail.session.history[0].text === 'reasoning text')
  check('detail includes recent timeline kinds',
    same(detail.session.timeline.map(item => item.kind), ['turn', 'step', 'tool', 'result', 'user', 'reply', 'end']))

  state.emit('agent/assistant-stream', {
    agent: agentOne,
    frame: { type: 'start', attemptId: 'attempt-1', revision: 0, turn: 2, step: 1, time: 2000 },
  })
  state.emit('agent/assistant-stream', {
    agent: agentOne,
    frame: { type: 'chunk', attemptId: 'attempt-1', revision: 1, chunk: { type: 'reasoning-delta', text: 'live thought' }, time: 2100 },
  })
  const streaming = await state.call('/api/session-manager/session', '?id=session-one')
  check('live reasoning stream is accumulated', streaming.session.thinking.live === true && includes(streaming.session.thinking.current, 'live thought'))
  check('live stream phase is thinking', streaming.session.progress.phase === 'thinking')
  state.emit('agent/assistant-stream', {
    agent: agentOne,
    frame: { type: 'chunk', attemptId: 'attempt-1', revision: 2, chunk: { type: 'tool-call-delta', name: 'write_file', argumentsDelta: '{"path":' }, time: 2200 },
  })
  const toolStream = await state.call('/api/session-manager/session', '?id=session-one')
  check('tool-call deltas update phase and tool name',
    toolStream.session.progress.phase === 'tool' && toolStream.session.progress.tool === 'write_file')
  state.emit('agent/assistant-stream', {
    agent: agentOne,
    frame: { type: 'end', attemptId: 'attempt-1', revision: 3, outcome: { kind: 'committed', eventType: 'assistant/attempt' }, time: 2300 },
  })
  const afterStream = await state.call('/api/session-manager/session', '?id=session-one')
  check('ending the stream remembers its reasoning',
    includes(afterStream.session.thinking.last, 'live thought'))

  const preset = await state.call('/api/session-manager/preset', '?name=demo')
  check('preset route returns the document', preset.ok === true && preset.document.content === 'document for demo')

  liveAgents = [agentTwo]
  state.emit('agent/disposed', { agent: agentOne })
  const afterDispose = await state.call('/api/session-manager/sessions')
  check('disposed session moves to ended', afterDispose.sessions.length === 1 && afterDispose.ended.length === 1)
  check('ended row keeps title and summary', afterDispose.ended[0].alive === false && afterDispose.ended[0].title === 'Demo session')
  const endedDetail = await state.call('/api/session-manager/session', '?id=session-one')
  check('ended session is still readable for a short window', endedDetail.ok === true && endedDetail.session.alive === false)
  const gone = await state.call('/api/session-manager/session', '?id=does-not-exist')
  check('unknown session id is rejected', gone.ok === false && gone.error === 'session is not live')

  for (const off of state.effects) off()
}

console.log(failed === 0 ? 'all passed' : failed + ' failed')
process.exit(failed === 0 ? 0 : 1)
