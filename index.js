/**
 * Session manager — host half.
 *
 * A read-only observation surface over the live Session registry:
 *
 *   GET /api/session-manager/sessions          live Sessions + compact previews
 *   GET /api/session-manager/session?id=...    one Session with its full live reasoning
 *   GET /api/session-manager/preset?name=...   one Agent preset document (read-only)
 *
 * The route belongs to the browser Peer of the Connection bridge, so only the
 * owner's own Harness window can read it. Nothing is written to a Session.
 *
 * Live reasoning is transient in the harness: `agent/assistant-stream` frames
 * carry reasoning/text deltas while a model call is in flight, and the final
 * `assistant/message` persists the assembled blocks. This plugin keeps a small
 * per-Session accumulator so the dashboard can show the current chain without
 * reloading or replaying the whole log.
 */

import { basename } from 'node:path'

/** Cordis plugin name. */
export const name = 'session-manager'

/** The Connection service owns the authenticated `/api` bridge. */
export const inject = ['connection']

/** Authenticated exact Fetch routes registered on the Connection bridge. */
const SESSIONS_ROUTE = '/api/session-manager/sessions'
const SESSION_ROUTE = '/api/session-manager/session'
const PRESET_ROUTE = '/api/session-manager/preset'

/** Per-field caps keep one chatty Session from bloating every poll. */
const MAX_REASONING_CHARS = 24000
const MAX_ANSWER_CHARS = 8000
const MAX_HISTORY_BLOCKS = 10
const MAX_HISTORY_CHARS = 6000
const MAX_TIMELINE = 60
const MAX_TOOL_ARGS = 600
const MAX_PREVIEW = 240
const ENDED_TTL_MS = 5 * 60 * 1000
const PRESET_CACHE_MS = 15000

/**
 * @param {unknown} value - candidate text.
 * @param {number} max - maximum UTF-16 length.
 * @returns {string} the value or its truncated prefix.
 */
function clip(value, max) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

/**
 * @param {unknown} value - candidate text.
 * @returns {string} the tail used in list previews.
 */
function previewOf(value) {
  const text = typeof value === 'string' ? value : ''
  if (text.length <= MAX_PREVIEW) return text.replace(/\s+/g, ' ').trim()
  return `…${text.slice(-MAX_PREVIEW).replace(/\s+/g, ' ').trim()}`
}

/**
 * @param {unknown} value - candidate value.
 * @returns {string} a base name, or an empty string.
 */
function baseNameOf(value) {
  if (typeof value !== 'string' || value === '') return ''
  try {
    return basename(value)
  } catch {
    return ''
  }
}

/**
 * Read one optional service without making it an activation dependency.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {string} service - service name.
 * @returns {any} the service, or undefined.
 */
function serviceOf(ctx, service) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(service) : undefined
  } catch {
    return undefined
  }
}

/**
 * Run a read that a partially composed host may not support yet.
 * @template T
 * @param {() => T} read - read to attempt.
 * @param {T} fallback - value used when the read throws.
 * @returns {T} the read result or the fallback.
 */
function safe(read, fallback) {
  try {
    const value = read()
    return value === undefined ? fallback : value
  } catch {
    return fallback
  }
}

/**
 * Name the base permission bundle from its two effective knobs. Used only when
 * this deployment does not mount the permission-presets service; it mirrors
 * the shipped read-only / workspace-write / danger-full-access table.
 * @param {unknown} sandbox - effective sandbox mode.
 * @param {unknown} approval - effective approval policy.
 * @returns {string} a preset-shaped label.
 */
export function derivePermissionName(sandbox, approval) {
  if (sandbox === 'danger-full-access' && approval === 'never') return 'danger-full-access'
  if (sandbox === 'workspace-write' && approval === 'ask') return 'workspace-write'
  if (sandbox === 'read-only' && approval === 'ask') return 'read-only'
  return 'custom'
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {object} config - bundle config (unused; reserved for future knobs).
 */
export function apply(ctx, config = {}) {
  const startedAt = Date.now()
  /** @type {Map<string, object>} */
  const activity = new Map()
  /** @type {Map<string, object>} */
  const streams = new Map()
  /** @type {Map<string, object>} */
  const ended = new Map()
  let presetCache = null
  let presetCacheAt = 0
  let presetPromise = null

  function ensureActivity(id) {
    let row = activity.get(id)
    if (row === undefined) {
      row = {
        id,
        primed: false,
        turn: 0,
        step: 0,
        phase: 'idle',
        turnStartedAt: null,
        lastEventAt: null,
        lastUserText: '',
        lastAnswer: '',
        lastReasoning: '',
        reasoningAt: null,
        reasoningTruncated: false,
        reasoningHistory: [],
        timeline: [],
        lastTool: null,
      }
      activity.set(id, row)
    }
    return row
  }

  function pushEvent(row, kind, label, at, detail) {
    row.timeline.push({
      kind,
      label: clip(label, 120),
      at: Number.isFinite(at) ? at : Date.now(),
      detail: detail === undefined ? '' : clip(detail, 360),
    })
    if (row.timeline.length > MAX_TIMELINE) row.timeline.splice(0, row.timeline.length - MAX_TIMELINE)
  }

  function rememberReasoning(row, text, at, turn, step) {
    const clean = typeof text === 'string' ? text.trim() : ''
    if (clean === '') return
    row.lastReasoning = clip(clean, MAX_HISTORY_CHARS)
    row.reasoningAt = Number.isFinite(at) ? at : Date.now()
    row.reasoningTruncated = clean.length > MAX_HISTORY_CHARS
    const previous = row.reasoningHistory[row.reasoningHistory.length - 1]
    if (previous !== undefined && previous.turn === turn && previous.step === step) {
      previous.text = row.lastReasoning
      previous.at = row.reasoningAt
    } else {
      row.reasoningHistory.push({
        turn,
        step,
        at: row.reasoningAt,
        text: row.lastReasoning,
      })
      if (row.reasoningHistory.length > MAX_HISTORY_BLOCKS) {
        row.reasoningHistory.splice(0, row.reasoningHistory.length - MAX_HISTORY_BLOCKS)
      }
    }
  }

  /**
   * Fold one persisted Session event into the live activity row.
   * @param {any} session - Session that appended the event.
   * @param {any} event - committed event.
   */
  function observeSessionEvent(session, event) {
    if (session === null || session === undefined || event === null || event === undefined) return
    const id = session.id
    if (typeof id !== 'string') return
    const row = ensureActivity(id)
    row.lastEventAt = Number.isFinite(event.time) ? event.time : Date.now()
    const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
    switch (event.type) {
      case 'turn/start':
        row.turn = Number.isFinite(data.turn) ? data.turn : row.turn + 1
        row.step = 0
        row.phase = 'running'
        row.turnStartedAt = row.lastEventAt
        row.lastTool = null
        pushEvent(row, 'turn', `第 ${row.turn} 回合开始`, row.lastEventAt)
        break
      case 'step/start':
        row.turn = Number.isFinite(data.turn) ? data.turn : row.turn
        row.step = Number.isFinite(data.step) ? data.step : row.step + 1
        row.phase = 'running'
        pushEvent(row, 'step', `第 ${row.turn} 回合 · 第 ${row.step} 步`, row.lastEventAt)
        break
      case 'tool/call':
        row.phase = 'tool'
        row.lastTool = {
          name: typeof data.name === 'string' ? data.name : 'tool',
          callId: typeof data.callId === 'string' ? data.callId : null,
          at: row.lastEventAt,
          done: false,
          args: clip(data.arguments, MAX_TOOL_ARGS),
        }
        pushEvent(row, 'tool', `调用工具 ${row.lastTool.name}`, row.lastEventAt, data.arguments)
        break
      case 'tool/result':
        if (row.lastTool !== null && row.lastTool.done !== true) row.lastTool.done = true
        row.phase = 'running'
        pushEvent(row, 'result', '工具返回', row.lastEventAt)
        break
      case 'user/message': {
        const source = data.source !== null && typeof data.source === 'object' ? data.source : {}
        if (source.kind === 'user') {
          const text = contentText(data.content)
          if (text !== '') {
            row.lastUserText = clip(text, 4000)
            pushEvent(row, 'user', '收到新消息', row.lastEventAt, text)
          }
        }
        break
      }
      case 'assistant/message': {
        const message = data.message !== null && typeof data.message === 'object' ? data.message : {}
        const content = Array.isArray(message.content) ? message.content : []
        const reasoning = content
          .filter(block => block !== null && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string')
          .map(block => block.text)
          .join('\n\n')
        const answer = content
          .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('')
        if (reasoning !== '') rememberReasoning(row, reasoning, row.lastEventAt, row.turn, row.step)
        if (answer !== '') row.lastAnswer = clip(answer, MAX_ANSWER_CHARS)
        row.phase = 'running'
        const interrupted = data.interrupted === true ? '（中断）' : ''
        pushEvent(row, 'reply', `第 ${row.step} 步完成${interrupted}`, row.lastEventAt, answer)
        break
      }
      case 'assistant/attempt':
        pushEvent(row, 'attempt', `第 ${row.step} 步尝试结束`, row.lastEventAt)
        break
      case 'turn/end':
        row.phase = 'idle'
        pushEvent(row, 'end', `第 ${row.turn} 回合结束`, row.lastEventAt)
        break
      default:
        break
    }
  }

  /**
   * Concatenate user-visible text blocks.
   * @param {unknown} content - message content blocks.
   * @returns {string} plain text.
   */
  function contentText(content) {
    if (!Array.isArray(content)) return ''
    const parts = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    return parts.join('')
  }

  /**
   * Seed a resumed/live Session's recent activity from its committed log.
   * @param {any} agent - live agent.
   */
  function prime(agent) {
    if (agent === null || agent === undefined || typeof agent.id !== 'string') return
    const row = ensureActivity(agent.id)
    if (row.primed) return
    row.primed = true
    let events = []
    try {
      events = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
    } catch {
      events = []
    }
    if (!Array.isArray(events) || events.length === 0) return
    const tail = events.slice(-500)
    for (const event of tail) observeSessionEvent(agent.session, event)
    row.timeline = row.timeline.slice(-12)
  }

  /**
   * Fold one live assistant-stream frame.
   * @param {any} agent - agent producing the frame.
   * @param {any} frame - start/chunk/end publication.
   */
  function observeStream(agent, frame) {
    if (agent === null || agent === undefined || typeof agent.id !== 'string' || frame === null || typeof frame !== 'object') return
    const id = agent.id
    const row = ensureActivity(id)
    const now = Number.isFinite(frame.time) ? frame.time : Date.now()
    if (frame.type === 'start') {
      streams.set(id, {
        attemptId: frame.attemptId ?? null,
        revision: frame.revision ?? 0,
        turn: frame.turn ?? row.turn,
        step: frame.step ?? row.step,
        reasoning: '',
        text: '',
        toolName: null,
        toolArgs: '',
        usage: null,
        phase: 'thinking',
        startedAt: now,
        updatedAt: now,
        ended: false,
        settledAt: null,
      })
      row.turn = Number.isFinite(frame.turn) ? frame.turn : row.turn
      row.step = Number.isFinite(frame.step) ? frame.step : row.step
      row.phase = 'thinking'
      row.lastEventAt = now
      return
    }
    let stream = streams.get(id)
    if (stream === undefined || (frame.attemptId !== null && frame.attemptId !== undefined && stream.attemptId !== frame.attemptId)) {
      stream = {
        attemptId: frame.attemptId ?? null,
        revision: frame.revision ?? 0,
        turn: row.turn,
        step: row.step,
        reasoning: '',
        text: '',
        toolName: null,
        toolArgs: '',
        usage: null,
        phase: 'thinking',
        startedAt: now,
        updatedAt: now,
        ended: false,
        settledAt: null,
      }
      streams.set(id, stream)
    }
    if (frame.type === 'chunk') {
      stream.revision = frame.revision ?? stream.revision
      stream.updatedAt = now
      const chunk = frame.chunk !== null && typeof frame.chunk === 'object' ? frame.chunk : {}
      switch (chunk.type) {
        case 'reasoning-delta':
          if (typeof chunk.text === 'string' && chunk.text !== '') {
            const next = stream.reasoning + chunk.text
            stream.reasoning = next.length > MAX_REASONING_CHARS ? next.slice(-MAX_REASONING_CHARS) : next
            stream.phase = 'thinking'
          }
          break
        case 'text-delta':
          if (typeof chunk.text === 'string' && chunk.text !== '') {
            const next = stream.text + chunk.text
            stream.text = next.length > MAX_ANSWER_CHARS ? next.slice(-MAX_ANSWER_CHARS) : next
            stream.phase = 'writing'
          }
          break
        case 'block-start':
          if (chunk.blockType === 'reasoning') stream.phase = 'thinking'
          else if (chunk.blockType === 'text') stream.phase = 'writing'
          else if (chunk.blockType === 'tool-call') stream.phase = 'tool'
          break
        case 'tool-call-delta':
          stream.phase = 'tool'
          if (typeof chunk.name === 'string' && chunk.name !== '') stream.toolName = chunk.name
          if (typeof chunk.argumentsDelta === 'string') {
            stream.toolArgs = clip(stream.toolArgs + chunk.argumentsDelta, MAX_TOOL_ARGS)
          }
          break
        case 'usage':
          if (chunk.usage !== null && typeof chunk.usage === 'object') stream.usage = chunk.usage
          break
        default:
          break
      }
      if (stream.phase === 'tool') row.phase = 'tool'
      else if (stream.phase === 'writing') row.phase = 'writing'
      else row.phase = 'thinking'
      row.lastEventAt = now
      return
    }
    if (frame.type === 'end') {
      stream.ended = true
      stream.settledAt = now
      stream.updatedAt = now
      stream.revision = frame.revision ?? stream.revision
      const outcome = frame.outcome !== null && typeof frame.outcome === 'object' ? frame.outcome : {}
      if (stream.reasoning !== '' && outcome.kind !== 'committed') {
        rememberReasoning(row, stream.reasoning, now, stream.turn, stream.step)
      }
      if (stream.reasoning !== '' && outcome.kind === 'committed' && outcome.eventType === 'assistant/attempt') {
        rememberReasoning(row, stream.reasoning, now, stream.turn, stream.step)
      }
      row.phase = 'running'
      row.lastEventAt = now
    }
  }

  /**
   * Resolve the Agent preset recorded by one Session.
   * @param {any} session - live Session.
   * @returns {string | null} preset id.
   */
  function presetIdOf(session) {
    const registry = serviceOf(ctx, 'agentPresets')
    if (registry !== undefined && typeof registry.presetForSession === 'function') {
      const id = safe(() => registry.presetForSession(session), null)
      if (typeof id === 'string' && id !== '') return id
    }
    const headerId = session?.header?.agentPreset
    return typeof headerId === 'string' && headerId !== '' ? headerId : null
  }

  /**
   * @returns {Promise<Array<object>>} declared presets, cached briefly.
   */
  async function presetRows() {
    if (presetCache !== null && Date.now() - presetCacheAt < PRESET_CACHE_MS) return presetCache
    if (presetPromise !== null) return presetPromise
    presetPromise = (async () => {
      const registry = serviceOf(ctx, 'agentPresets')
      if (registry === undefined || typeof registry.list !== 'function') return []
      try {
        const rows = await registry.list()
        return Array.isArray(rows) ? rows : []
      } catch (error) {
        ctx.logger.warn(`session-manager: preset list failed: ${String(error)}`)
        return []
      }
    })()
    try {
      presetCache = await presetPromise
      presetCacheAt = Date.now()
      return presetCache
    } finally {
      presetPromise = null
    }
  }

  /**
   * Read the effective permission facts of one Session.
   * @param {any} session - live Session.
   * @returns {object} permission preset, effective sandbox, approval, and roots.
   */
  function permissionOf(session) {
    const registry = serviceOf(ctx, 'permissionPresets')
    const checkpoint = checkpointOf(session)
    const projected = checkpoint?.permissions?.val
    let preset = projected !== null && typeof projected === 'object' && typeof projected.currentValue === 'string'
      ? projected.currentValue
      : null
    let registryError = null
    if (preset === null || preset === '') {
      if (registry !== undefined && typeof registry.current === 'function') {
        try {
          preset = registry.current(session)
        } catch (error) {
          registryError = error instanceof Error ? error.message : String(error)
          preset = null
        }
      }
    }
    if (typeof preset !== 'string' || preset === '') preset = null
    const checkpointOption = preset !== null && registry !== undefined && typeof registry.optionOf === 'function'
      ? safe(() => registry.optionOf(preset), null)
      : null
    const resolved = preset !== null && registry !== undefined && typeof registry.resolve === 'function'
      ? safe(() => registry.resolve(preset), null)
      : null
    const approvalState = checkpoint?.approvalState?.val
    const approval = approvalState !== null && typeof approvalState === 'object' ? approvalState : null
    const configuredApproval = safe(() => serviceOf(ctx, 'approval')?.config?.policy ?? null, null)
    const sandboxOverride = checkpoint?.sandboxMode?.val ?? null
    const policy = safe(() => serviceOf(ctx, 'sandboxPolicy')?.resolve?.({ session }) ?? null, null)
    const sandbox = policy !== null && typeof policy.mode === 'string' ? policy.mode : resolved?.sandbox ?? null
    const approvalPolicy = approval !== null && typeof approval.policy === 'string'
      ? approval.policy
      : configuredApproval ?? resolved?.approval ?? null
    let source = 'service'
    if (preset === null) {
      preset = derivePermissionName(sandbox, approvalPolicy)
      source = 'derived'
    }
    return {
      preset,
      name: checkpointOption !== null && typeof checkpointOption.name === 'string' ? checkpointOption.name : preset,
      description: checkpointOption !== null && typeof checkpointOption.description === 'string'
        ? checkpointOption.description
        : null,
      sandbox,
      sandboxOverride,
      workspaceRoot: policy !== null && typeof policy.workspaceRoot === 'string' ? policy.workspaceRoot : null,
      additionalWritableRoots: policy !== null && Array.isArray(policy.additionalWritableRoots)
        ? policy.additionalWritableRoots.filter(root => typeof root === 'string')
        : [],
      approvalPolicy,
      approvalTurnOpen: approval !== null && approval.turnOpen === true,
      source,
      registryError,
    }
  }

  /**
   * @param {any} session - live Session.
   * @returns {any} the Session projection checkpoint, or null.
   */
  function checkpointOf(session) {
    const projections = serviceOf(ctx, 'sessionProjections')
    if (projections === undefined || typeof projections.checkpoint !== 'function') return null
    return safe(() => projections.checkpoint(session), null)
  }

  /**
   * @param {any} agent - live agent.
   * @returns {object | null} current model route.
   */
  function modelOf(agent) {
    const current = safe(() => agent.model?.current?.() ?? null, null)
    if (current !== null && typeof current.provider === 'string' && typeof current.model === 'string') {
      return {
        provider: current.provider,
        model: current.model,
        reasoningEffort: typeof current.reasoningEffort === 'string' ? current.reasoningEffort : null,
      }
    }
    const checkpoint = checkpointOf(agent.session)
    const last = checkpoint?.modelSelection?.val?.lastUsed
    if (last !== null && typeof last === 'object' && typeof last.provider === 'string' && typeof last.model === 'string') {
      return {
        provider: last.provider,
        model: last.model,
        reasoningEffort: typeof last.reasoningEffort === 'string' ? last.reasoningEffort : null,
      }
    }
    return null
  }

  /**
   * @param {any} agent - live agent.
   * @param {object} row - activity row.
   * @param {object | undefined} stream - live attempt.
   * @returns {object} phase and position.
   */
  function progressOf(agent, row, stream) {
    const running = agent.status === 'running'
    let phase = running ? 'running' : 'idle'
    if (running) {
      if (stream !== undefined && stream.ended !== true) {
        phase = stream.phase
      } else if (row.lastTool !== null && row.lastTool.done !== true) {
        phase = 'tool'
      } else {
        phase = 'running'
      }
    }
    return {
      turn: row.turn,
      step: row.step,
      phase,
      tool: stream !== undefined && typeof stream.toolName === 'string' ? stream.toolName : row.lastTool?.name ?? null,
      since: row.turnStartedAt,
      live: running,
    }
  }

  /**
   * Build one Session row for the dashboard.
   * @param {any} agent - live agent.
   * @param {Map<string, object>} presets - preset metadata by id.
   * @param {boolean} full - include full reasoning and timeline.
   * @returns {object} serializable row.
   */
  function sessionRow(agent, presets, full) {
    const session = agent.session
    const header = session.header
    const row = ensureActivity(agent.id)
    prime(agent)
    const stream = streams.get(agent.id)
    const checkpoint = checkpointOf(session)
    const title = typeof checkpoint?.title?.val === 'string' ? checkpoint.title.val : null
    const cwd = typeof header.cwd === 'string' ? header.cwd : checkpoint?.workingDirectory?.val ?? null
    const presetId = presetIdOf(session)
    const presetMeta = presetId === null ? null : presets.get(presetId) ?? null
    const live = stream !== undefined && stream.ended !== true
    const current = live ? stream.reasoning : ''
    const last = row.lastReasoning !== '' ? row.lastReasoning : row.reasoningHistory.at(-1)?.text ?? ''
    const previewSource = current !== '' ? current : last
    const history = full ? row.reasoningHistory.slice(-MAX_HISTORY_BLOCKS) : []
    const timeline = full ? row.timeline.slice(-30) : row.timeline.slice(-4)
    const tokenUsage = checkpoint?.tokenUsage?.val ?? null
    const pressure = checkpoint?.contextPressure?.val ?? null
    const stats = checkpoint?.sessionStats?.val ?? null
    const subagentIdentity = checkpoint?.subagent?.val?.identity ?? null
    return {
      id: agent.id,
      alive: true,
      status: agent.status,
      title,
      displayTitle: title !== null && title !== '' ? title : baseNameOf(cwd) || agent.id,
      cwd,
      createdAt: header.createdAt,
      updatedAt: row.lastEventAt ?? header.createdAt,
      parentSessionId: typeof header.parentSession === 'string' ? header.parentSession : null,
      origin: typeof header.origin === 'string' ? header.origin : null,
      delegationDepth: Number.isFinite(header.delegationDepth) ? header.delegationDepth : 0,
      blank: checkpoint?.sessionListMetadata?.val?.blank === true,
      preset: {
        id: presetId,
        name: presetMeta !== null && typeof presetMeta.name === 'string' ? presetMeta.name : null,
        description: presetMeta !== null && typeof presetMeta.description === 'string' ? presetMeta.description : null,
        broken: presetMeta !== null && typeof presetMeta.broken === 'string' ? presetMeta.broken : null,
        available: presetMeta !== null,
      },
      permission: permissionOf(session),
      model: modelOf(agent),
      stats,
      tokens: tokenUsage,
      pressure,
      subagent: subagentIdentity !== null && typeof subagentIdentity === 'object' ? {
        label: typeof subagentIdentity.label === 'string' ? subagentIdentity.label : null,
        mode: typeof subagentIdentity.mode === 'string' ? subagentIdentity.mode : null,
      } : null,
      progress: progressOf(agent, row, stream),
      thinking: {
        live: live && agent.status === 'running',
        preview: previewOf(previewSource),
        current: full ? clip(current, MAX_REASONING_CHARS) : '',
        last: full ? clip(last, MAX_HISTORY_CHARS) : '',
        updatedAt: stream?.updatedAt ?? row.reasoningAt ?? null,
        truncated: current.length > MAX_REASONING_CHARS || last.length > MAX_HISTORY_CHARS,
      },
      timeline,
      history,
      lastUserText: full ? row.lastUserText : '',
      lastAnswer: full ? row.lastAnswer : '',
      lastTool: row.lastTool,
    }
  }

  /**
   * Keep a short-lived row after an Agent is disposed, so the dashboard shows a
   * Session ending instead of silently dropping it between polls.
   * @param {any} agent - disposed agent.
   */
  function rememberEnded(agent) {
    if (agent === null || agent === undefined || typeof agent.id !== 'string') return
    const row = activity.get(agent.id)
    if (row === undefined) return
    const checkpoint = checkpointOf(agent.session)
    const title = typeof checkpoint?.title?.val === 'string' ? checkpoint.title.val : null
    ended.set(agent.id, {
      id: agent.id,
      alive: false,
      status: 'ended',
      title,
      displayTitle: title !== null && title !== '' ? title : baseNameOf(agent.session?.header?.cwd) || agent.id,
      cwd: typeof agent.session?.header?.cwd === 'string' ? agent.session.header.cwd : null,
      preset: { id: typeof agent.session?.header?.agentPreset === 'string' ? agent.session.header.agentPreset : null },
      lastReasoning: row.lastReasoning,
      lastAnswer: row.lastAnswer,
      endedAt: Date.now(),
      updatedAt: row.lastEventAt ?? Date.now(),
    })
    activity.delete(agent.id)
    streams.delete(agent.id)
  }

  ctx.effect(() => {
    const offs = []
    offs.push(ctx.on('agent/created', ({ agent }) => { prime(agent) }, { global: true }))
    offs.push(ctx.on('agent/disposed', ({ agent }) => { rememberEnded(agent) }, { global: true }))
    offs.push(ctx.on('agent/status', ({ agent, status }) => {
      const row = activity.get(agent.id)
      if (row !== undefined) {
        row.phase = status === 'running' ? 'running' : 'idle'
        row.lastEventAt = Math.max(row.lastEventAt ?? 0, Date.now())
      }
    }, { global: true }))
    offs.push(ctx.on('agent/assistant-stream', ({ agent, frame }) => { observeStream(agent, frame) }, { global: true }))
    offs.push(ctx.on('session/event', (session, event) => { observeSessionEvent(session, event) }))
    return () => {
      for (const off of offs) {
        try { off() } catch { /* disposal must continue */ }
      }
    }
  }, 'session-manager: live observers')

  ctx.effect(() => ctx.connection.fetch.register({
    path: SESSIONS_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => {
      try {
        const agents = serviceOf(ctx, 'agents')
        const list = agents !== undefined && typeof agents.list === 'function' ? agents.list() : []
        const presets = await presetRows()
        const byId = new Map(presets.map(row => [row.id, row]))
        const sessions = []
        for (const agent of list) {
          try {
            sessions.push(sessionRow(agent, byId, false))
          } catch (error) {
            sessions.push({
              id: agent.id,
              alive: true,
              status: agent.status,
              displayTitle: agent.id,
              error: error instanceof Error ? error.message : String(error),
            })
          }
        }
        sessions.sort((left, right) => {
          const running = (right.status === 'running' ? 1 : 0) - (left.status === 'running' ? 1 : 0)
          return running !== 0 ? running : (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
        })
        const endedRows = []
        const now = Date.now()
        for (const [id, row] of ended) {
          if (now - row.endedAt > ENDED_TTL_MS) {
            ended.delete(id)
          } else {
            endedRows.push({ ...row, thinking: { preview: previewOf(row.lastReasoning), live: false } })
          }
        }
        endedRows.sort((left, right) => right.endedAt - left.endedAt)
        const running = sessions.filter(row => row.status === 'running').length
        const subagents = sessions.filter(row => row.parentSessionId !== null || row.origin === 'subagent').length
        const blank = sessions.filter(row => row.blank === true).length
        const presetIds = new Set(sessions.map(row => row.preset?.id).filter(id => typeof id === 'string' && id !== ''))
        return json({
          ok: true,
          generatedAt: now,
          startedAt,
          counts: {
            live: sessions.length,
            running,
            idle: sessions.length - running,
            subagents,
            blank,
            presets: presetIds.size,
          },
          sessions,
          ended: endedRows,
        })
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'session-manager: ' + SESSIONS_ROUTE)

  ctx.effect(() => ctx.connection.fetch.register({
    path: SESSION_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        const url = new URL(request.url)
        const id = url.searchParams.get('id')
        if (typeof id !== 'string' || id === '') return json({ ok: false, error: 'missing session id' })
        const agents = serviceOf(ctx, 'agents')
        const list = agents !== undefined && typeof agents.list === 'function' ? agents.list() : []
        const agent = list.find(candidate => candidate.id === id)
        if (agent === undefined) {
          const stale = ended.get(id)
          if (stale !== undefined) return json({ ok: true, session: stale, generatedAt: Date.now() })
          return json({ ok: false, error: 'session is not live' })
        }
        const presets = await presetRows()
        const byId = new Map(presets.map(row => [row.id, row]))
        return json({ ok: true, session: sessionRow(agent, byId, true), generatedAt: Date.now() })
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'session-manager: ' + SESSION_ROUTE)

  ctx.effect(() => ctx.connection.fetch.register({
    path: PRESET_ROUTE,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      try {
        const url = new URL(request.url)
        const preset = url.searchParams.get('name')
        if (typeof preset !== 'string' || preset === '') return json({ ok: false, error: 'missing preset name' })
        const registry = serviceOf(ctx, 'agentPresets')
        if (registry === undefined || typeof registry.readDocument !== 'function') {
          return json({ ok: false, error: 'agent preset registry is unavailable' })
        }
        const document = await registry.readDocument(preset)
        return json({ ok: true, document })
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'session-manager: ' + PRESET_ROUTE)
}

/**
 * @param {unknown} value - JSON-serializable value.
 * @returns {Response} a no-store JSON response.
 */
function json(value) {
  return new Response(JSON.stringify(value), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
