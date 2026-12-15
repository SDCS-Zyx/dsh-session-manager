window.__ModuleLoader__.load({
  id: 'dsh-session-manager',
  factory(require) {
    /**
     * Session manager — browser half.
     *
     * A read-only dashboard for the live Session registry: how many Sessions are
     * open, which Agent preset each one composed, its effective permission, and
     * the reasoning chain currently streaming through it.
     *
     * Data comes from three authenticated Host routes registered by this
     * bundle's host half (`index.js`). The page polls while it is mounted; the
     * routes only read, never write a Session.
     */
    const React = require('react');
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useMemo = React.useMemo;
    const useRef = React.useRef;

    const PACKAGE = 'dsh-session-manager';
    const PANEL_ID = 'session-manager';
    const SESSIONS_ENDPOINT = '/api/session-manager/sessions';
    const SESSION_ENDPOINT = '/api/session-manager/session';
    const PRESET_ENDPOINT = '/api/session-manager/preset';
    const SESSIONS_POLL_MS = 1500;
    const DETAIL_POLL_MS = 800;

    function cx() {
      const parts = [];
      for (let index = 0; index < arguments.length; index += 1) {
        const value = arguments[index];
        if (typeof value === 'string' && value !== '') parts.push(value);
      }
      return parts.join(' ');
    }

    function shortId(id) {
      return String(id || '').replace(/^session-/, '').slice(0, 8) || '—';
    }

    function fmtClock(ts) {
      if (!Number.isFinite(ts)) return '—';
      try {
        return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
      } catch {
        return '—';
      }
    }

    function fmtDate(ts) {
      if (!Number.isFinite(ts)) return '—';
      try {
        return new Date(ts).toLocaleString('zh-CN', { hour12: false });
      } catch {
        return '—';
      }
    }

    function fmtRel(ts, now) {
      if (!Number.isFinite(ts) || ts <= 0) return '—';
      const diff = Math.max(0, now - ts);
      if (diff < 5000) return '刚刚';
      if (diff < 60000) return Math.floor(diff / 1000) + ' 秒前';
      if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
      if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
      return fmtDate(ts);
    }

    function fmtDuration(ms) {
      if (!Number.isFinite(ms) || ms <= 0) return '—';
      const seconds = Math.floor(ms / 1000);
      if (seconds < 60) return seconds + ' 秒';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return minutes + ' 分 ' + (seconds % 60) + ' 秒';
      return Math.floor(minutes / 60) + ' 小时 ' + (minutes % 60) + ' 分';
    }

    function textOf(value) {
      return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
    }

    function phaseText(phase) {
      switch (phase) {
        case 'running': return '运行中';
        case 'thinking': return '思考中';
        case 'writing': return '输出中';
        case 'tool': return '调用工具';
        case 'idle': return '空闲';
        case 'ended': return '已结束';
        default: return phase || '—';
      }
    }

    function phaseTone(phase) {
      if (phase === 'thinking') return 'thinking';
      if (phase === 'writing') return 'writing';
      if (phase === 'tool') return 'tool';
      if (phase === 'running') return 'running';
      return 'idle';
    }

    function permissionTone(preset) {
      if (preset === 'danger-full-access') return 'red';
      if (preset === 'workspace-write') return 'green';
      if (preset === 'read-only') return 'blue';
      if (preset === 'auto') return 'purple';
      return 'neutral';
    }

    /** Colour any preset id deterministically so every deployment gets variety without a hardcoded list. */
    function presetTone(id) {
      const key = textOf(id);
      if (key === '') return 'neutral';
      const tones = ['blue', 'pink', 'purple', 'amber'];
      let sum = 0;
      for (let index = 0; index < key.length; index += 1) sum = (sum + key.charCodeAt(index)) % 9973;
      return tones[sum % tones.length];
    }

    function modelText(model) {
      if (model === null || typeof model !== 'object') return '—';
      const route = textOf(model.provider) + ' / ' + textOf(model.model);
      const effort = textOf(model.reasoningEffort);
      return effort === '' ? route : route + ' · ' + effort;
    }

    function tokenSummary(tokens) {
      if (tokens === null || typeof tokens !== 'object') return null;
      const totals = tokens.totals;
      if (totals === null || typeof totals !== 'object') return null;
      return {
        input: Number.isFinite(totals.uncachedInputTokens) ? totals.uncachedInputTokens : 0,
        output: Number.isFinite(totals.outputTokens) ? totals.outputTokens : 0,
        cacheRead: Number.isFinite(totals.cacheReadTokens) ? totals.cacheReadTokens : 0,
        cacheWrite: Number.isFinite(totals.cacheWriteTokens) ? totals.cacheWriteTokens : 0,
      };
    }

    function compactNumber(value) {
      if (!Number.isFinite(value) || value <= 0) return '0';
      if (value >= 1000000) return (value / 1000000).toFixed(1) + 'M';
      if (value >= 1000) return (value / 1000).toFixed(1) + 'k';
      return String(Math.round(value));
    }

    function copyText(value) {
      const text = textOf(value);
      if (text === '') return;
      try {
        void navigator.clipboard.writeText(text);
      } catch {
        /* clipboard may be unavailable; this is a convenience action */
      }
    }

    /** Decorative sidebar glyph: a stack of conversation windows. */
    function SessionManagerIcon(props) {
      const size = Number.isFinite(props && props.size) ? props.size : 16;
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 3 }),
        h('path', { d: 'M3.5 9h17' }),
        h('path', { d: 'M7.5 13h5.5' }),
        h('path', { d: 'M7.5 16h8.5' }),
        h('circle', { cx: 16.8, cy: 13.2, r: 1.2, fill: 'currentColor', stroke: 'none' }),
      );
    }

    /** One live (or recently ended) Session row. */
    function SessionRow(props) {
      const row = props.row;
      const running = row.status === 'running';
      const phase = row.alive === false
        ? 'ended'
        : row.progress && row.progress.phase ? row.progress.phase : running ? 'running' : 'idle';
      const presetId = row.preset && row.preset.id ? row.preset.id : null;
      const presetName = row.preset && row.preset.name ? row.preset.name : presetId;
      const permission = row.permission && row.permission.preset ? row.permission.preset : null;
      const preview = row.thinking && row.thinking.preview
        ? row.thinking.preview
        : row.alive === false ? '会话已结束' : row.blank ? '空白会话' : '';
      return h('button', {
        type: 'button',
        className: cx('sm-row', props.selected ? 'selected' : '', row.alive === false ? 'ended' : '', running ? 'running' : ''),
        onClick: props.onSelect,
      },
        h('span', { className: cx('sm-dot', running ? 'on' : 'off') }),
        h('span', { className: 'sm-row-main' },
          h('span', { className: 'sm-row-title' }, row.displayTitle || shortId(row.id)),
          h('span', { className: 'sm-row-sub' },
            h('span', { className: 'sm-mini-badge ' + (presetId ? 'preset-' + presetTone(presetId) : '') }, presetName || '无预设'),
            permission === null ? null : h('span', { className: 'sm-mini-badge perm-' + permissionTone(permission) }, permission),
            row.parentSessionId === null || row.parentSessionId === undefined
              ? null : h('span', { className: 'sm-mini-badge sub' }, '子会话'),
            h('span', { className: 'sm-row-workspace' }, textOf(row.cwd) || '—'),
          ),
          preview === '' ? null : h('span', { className: 'sm-row-think' }, preview),
        ),
        h('span', { className: 'sm-row-right' },
          h('span', { className: 'sm-row-phase ' + phaseTone(phase) }, phaseText(phase)),
          h('span', { className: 'sm-row-time' }, fmtRel(row.updatedAt, props.now)),
        ),
      );
    }

    function Card(props) {
      return h('section', { className: cx('sm-card', props.className) },
        h('div', { className: 'sm-card-title' },
          h('span', null, props.title),
          props.extra === undefined ? null : props.extra,
        ),
        props.children,
      );
    }

    function EmptyState(props) {
      return h('div', { className: 'sm-empty' },
        h('div', { className: 'sm-empty-mark' }, '◌'),
        h('div', { className: 'sm-empty-title' }, props.title || '没有会话'),
        h('div', { className: 'sm-empty-text' }, props.text || '打开一个会话后，它会出现在这里。'),
      );
    }

    /** The management page registered into the layout's `main` seat. */
    function SessionManagerPage(props) {
      const [snapshot, setSnapshot] = useState({ loading: true, data: null, error: null });
      const [detail, setDetail] = useState({ loading: false, data: null, error: null });
      const [selectedId, setSelectedId] = useState(null);
      const [query, setQuery] = useState('');
      const [filter, setFilter] = useState('all');
      const [auto, setAuto] = useState(true);
      const [refreshKey, setRefreshKey] = useState(0);
      const [now, setNow] = useState(Date.now());
      const [doc, setDoc] = useState(null);
      const thinkingRef = useRef(null);

      const openSession = typeof props.openSession === 'function' ? props.openSession : null;

      useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
      }, []);

      useEffect(() => {
        let alive = true;
        let timer = null;
        let controller = null;
        async function load() {
          if (controller !== null) controller.abort();
          controller = new AbortController();
          try {
            const response = await fetch(SESSIONS_ENDPOINT, { cache: 'no-store', signal: controller.signal });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const body = await response.json();
            if (!alive) return;
            if (body && body.ok === true) {
              setSnapshot({ loading: false, data: body, error: null });
            } else {
              setSnapshot(previous => ({ ...previous, loading: false, error: body && body.error ? body.error : '读取失败' }));
            }
          } catch (error) {
            if (!alive || (error && error.name === 'AbortError')) return;
            setSnapshot(previous => ({ ...previous, loading: false, error: error instanceof Error ? error.message : String(error) }));
          }
        }
        void load();
        if (auto) timer = setInterval(load, SESSIONS_POLL_MS);
        return () => {
          alive = false;
          if (timer !== null) clearInterval(timer);
          if (controller !== null) controller.abort();
        };
      }, [auto, refreshKey]);

      const liveSessions = snapshot.data && Array.isArray(snapshot.data.sessions) ? snapshot.data.sessions : [];
      const endedSessions = snapshot.data && Array.isArray(snapshot.data.ended) ? snapshot.data.ended : [];

      useEffect(() => {
        if (snapshot.data === null) return;
        const all = [];
        for (const row of liveSessions) all.push(row);
        for (const row of endedSessions) all.push(row);
        if (selectedId !== null && all.some(row => row.id === selectedId)) return;
        const next = liveSessions.find(row => row.status === 'running') || liveSessions[0] || endedSessions[0] || null;
        setSelectedId(next === null ? null : next.id);
      }, [snapshot.data, selectedId]);

      useEffect(() => {
        if (selectedId === null || selectedId === '') {
          setDetail({ loading: false, data: null, error: null });
          return undefined;
        }
        let alive = true;
        let timer = null;
        let controller = null;
        setDetail(previous => previous.data && previous.data.id === selectedId
          ? previous
          : { loading: true, data: null, error: null });
        async function load() {
          if (controller !== null) controller.abort();
          controller = new AbortController();
          try {
            const response = await fetch(SESSION_ENDPOINT + '?id=' + encodeURIComponent(selectedId), {
              cache: 'no-store',
              signal: controller.signal,
            });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const body = await response.json();
            if (!alive) return;
            if (body && body.ok === true && body.session) {
              setDetail({ loading: false, data: body.session, error: null });
            } else {
              setDetail(previous => ({ ...previous, loading: false, error: body && body.error ? body.error : '读取失败' }));
            }
          } catch (error) {
            if (!alive || (error && error.name === 'AbortError')) return;
            setDetail(previous => ({ ...previous, loading: false, error: error instanceof Error ? error.message : String(error) }));
          }
        }
        void load();
        if (auto) timer = setInterval(load, DETAIL_POLL_MS);
        return () => {
          alive = false;
          if (timer !== null) clearInterval(timer);
          if (controller !== null) controller.abort();
        };
      }, [selectedId, auto, refreshKey]);

      const counts = snapshot.data && snapshot.data.counts
        ? snapshot.data.counts
        : { live: 0, running: 0, idle: 0, subagents: 0, blank: 0, presets: 0 };

      const rows = useMemo(() => {
        const needle = query.trim().toLowerCase();
        const all = [];
        for (const row of liveSessions) all.push(row);
        for (const row of endedSessions) all.push(row);
        const filtered = all.filter(row => {
          if (filter === 'running' && row.status !== 'running') return false;
          if (filter === 'idle' && row.status !== 'idle') return false;
          if (filter === 'subagent' && !(row.parentSessionId !== null && row.parentSessionId !== undefined || row.origin === 'subagent')) return false;
          if (filter === 'ended' && row.alive !== false) return false;
          if (needle === '') return true;
          const corpus = [
            row.displayTitle, row.title, row.id, row.cwd,
            row.preset && row.preset.id, row.preset && row.preset.name,
            row.permission && row.permission.preset,
            row.model && row.model.provider, row.model && row.model.model,
            row.thinking && row.thinking.preview,
          ].map(textOf).join(' ').toLowerCase();
          return corpus.includes(needle);
        });
        filtered.sort((left, right) => {
          const leftEnded = left.alive === false ? 1 : 0;
          const rightEnded = right.alive === false ? 1 : 0;
          if (leftEnded !== rightEnded) return leftEnded - rightEnded;
          const leftRunning = left.status === 'running' ? 1 : 0;
          const rightRunning = right.status === 'running' ? 1 : 0;
          if (leftRunning !== rightRunning) return rightRunning - leftRunning;
          return (right.updatedAt || 0) - (left.updatedAt || 0);
        });
        return filtered;
      }, [liveSessions, endedSessions, query, filter]);

      const selectedSummary = detail.data && detail.data.id === selectedId
        ? detail.data
        : rows.find(row => row.id === selectedId) || null;
      const session = selectedSummary;

      useEffect(() => {
        if (thinkingRef.current === null) return;
        if (session === null || session.thinking === undefined || session.thinking.live !== true) return;
        const element = thinkingRef.current;
        element.scrollTop = element.scrollHeight;
      }, [session === null ? null : session.thinking && session.thinking.updatedAt, session === null ? null : session.thinking && session.thinking.current]);

      function loadPresetDocument() {
        const presetId = session && session.preset && session.preset.id ? session.preset.id : null;
        if (presetId === null) return;
        setDoc({ name: presetId, loading: true, content: '', error: null });
        fetch(PRESET_ENDPOINT + '?name=' + encodeURIComponent(presetId), { cache: 'no-store' })
          .then(async response => {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const body = await response.json();
            if (body && body.ok === true && body.document) {
              setDoc({ name: presetId, loading: false, content: textOf(body.document.content), error: null });
            } else {
              setDoc({ name: presetId, loading: false, content: '', error: body && body.error ? body.error : '读取失败' });
            }
          })
          .catch(error => setDoc({ name: presetId, loading: false, content: '', error: error instanceof Error ? error.message : String(error) }));
      }

      const phase = session && session.alive === false
        ? 'ended'
        : session && session.progress && session.progress.phase
          ? session.progress.phase
          : session && session.status === 'running' ? 'running' : 'idle';
      const tokens = session ? tokenSummary(session.tokens) : null;
      const pressure = session && session.pressure && Number.isFinite(session.pressure.surfaceTokens) && Number.isFinite(session.pressure.contextWindow)
        ? Math.min(100, Math.round((session.pressure.surfaceTokens / session.pressure.contextWindow) * 100))
        : null;
      const history = session && Array.isArray(session.history) ? session.history : [];
      const liveThinking = session && session.thinking && session.thinking.live === true ? textOf(session.thinking.current) : '';
      const lastThinking = session && session.thinking ? textOf(session.thinking.last) : '';
      const hasThinking = liveThinking !== '' || history.length > 0 || lastThinking !== '';
      const childSessions = selectedId === null
        ? []
        : liveSessions.filter(row => row.parentSessionId === selectedId);

      return h('div', { className: 'sm-page' },
        h('header', { className: 'sm-head' },
          h('div', { className: 'sm-head-title' },
            h('h1', null, '会话管理'),
            h('p', null, '实时查看 DSH 里的会话、预设、权限和思考链'),
          ),
          h('div', { className: 'sm-head-actions' },
            h('span', { className: 'sm-live-tag' },
              h('span', { className: cx('sm-dot', auto ? 'on' : 'off') }),
              auto ? '实时刷新' : '已暂停'),
            h('button', {
              type: 'button',
              className: 'sm-btn',
              onClick: () => setAuto(value => !value),
            }, auto ? '暂停' : '继续'),
            h('button', {
              type: 'button',
              className: 'sm-btn',
              onClick: () => setRefreshKey(value => value + 1),
            }, '刷新'),
          ),
        ),
        snapshot.error === null ? null : h('div', { className: 'sm-error-bar' }, '刷新失败：' + snapshot.error),
        h('div', { className: 'sm-stats' },
          h('div', { className: 'sm-stat' },
            h('div', { className: 'sm-stat-label' }, '活跃会话'),
            h('div', { className: 'sm-stat-value' }, String(counts.live)),
            h('div', { className: 'sm-stat-note' }, '当前打开的会话'),
          ),
          h('div', { className: 'sm-stat' },
            h('div', { className: 'sm-stat-label' }, '运行中'),
            h('div', { className: 'sm-stat-value' }, String(counts.running)),
            h('div', { className: 'sm-stat-note' }, '正在跑回合'),
          ),
          h('div', { className: 'sm-stat' },
            h('div', { className: 'sm-stat-label' }, '空闲'),
            h('div', { className: 'sm-stat-value' }, String(counts.idle)),
            h('div', { className: 'sm-stat-note' }, '等待下一条消息'),
          ),
          h('div', { className: 'sm-stat' },
            h('div', { className: 'sm-stat-label' }, '子会话'),
            h('div', { className: 'sm-stat-value' }, String(counts.subagents)),
            h('div', { className: 'sm-stat-note' }, 'Subagent · 预设 ' + String(counts.presets) + ' 种'),
          ),
        ),
        h('div', { className: 'sm-body' },
          h('aside', { className: 'sm-list-pane' },
            h('div', { className: 'sm-toolbar' },
              h('input', {
                className: 'sm-search',
                type: 'search',
                placeholder: '搜索会话、预设、路径…',
                value: query,
                onChange: event => setQuery(event.target.value),
              }),
            ),
            h('div', { className: 'sm-filters' },
              h('button', { type: 'button', className: cx('sm-chip', filter === 'all' ? 'on' : ''), onClick: () => setFilter('all') }, '全部'),
              h('button', { type: 'button', className: cx('sm-chip', filter === 'running' ? 'on' : ''), onClick: () => setFilter('running') }, '运行中'),
              h('button', { type: 'button', className: cx('sm-chip', filter === 'idle' ? 'on' : ''), onClick: () => setFilter('idle') }, '空闲'),
              h('button', { type: 'button', className: cx('sm-chip', filter === 'subagent' ? 'on' : ''), onClick: () => setFilter('subagent') }, '子会话'),
              endedSessions.length === 0 ? null : h('button', {
                type: 'button',
                className: cx('sm-chip', filter === 'ended' ? 'on' : ''),
                onClick: () => setFilter('ended'),
              }, '刚结束 ' + String(endedSessions.length)),
            ),
            h('div', { className: 'sm-list' },
              snapshot.error !== null && rows.length === 0
                ? h('div', { className: 'sm-inline-error' }, '读取失败：' + snapshot.error)
                : rows.length === 0
                  ? h('div', { className: 'sm-list-empty' }, snapshot.loading ? '正在读取…' : '没有匹配的会话')
                  : rows.map(row => h(SessionRow, {
                    key: row.id,
                    row: row,
                    selected: row.id === selectedId,
                    now: now,
                    onSelect: () => setSelectedId(row.id),
                  })),
            ),
          ),
          h('section', { className: 'sm-detail-pane' },
            session === null
              ? h(EmptyState, {
                title: snapshot.loading ? '正在读取会话…' : '现在没有开着的会话',
                text: '在新对话里打开一个会话，或从左侧选中刚刚结束的会话。',
              })
              : h('div', { className: 'sm-detail' },
                h('div', { className: 'sm-detail-head' },
                  h('div', { className: 'sm-detail-title' },
                    h('h2', null, session.displayTitle || shortId(session.id)),
                    h('div', { className: 'sm-detail-badges' },
                      h('span', { className: cx('sm-badge', 'phase-' + phaseTone(phase)) }, phaseText(phase)),
                      session.alive === false ? h('span', { className: 'sm-badge neutral' }, '已结束') : null,
                      session.blank === true ? h('span', { className: 'sm-badge neutral' }, '空白会话') : null,
                      session.parentSessionId ? h('span', { className: 'sm-badge sub' }, '子会话') : null,
                    ),
                  ),
                  h('div', { className: 'sm-detail-actions' },
                    openSession !== null && session.alive !== false
                      ? h('button', { type: 'button', className: 'sm-btn primary', onClick: () => openSession(session.id) }, '打开会话')
                      : null,
                    h('button', { type: 'button', className: 'sm-btn', onClick: () => copyText(session.id) }, '复制 ID'),
                  ),
                ),
                h('div', { className: 'sm-meta' },
                  h('span', null, 'ID ', h('code', null, shortId(session.id))),
                  h('span', null, '工作区 ', h('code', null, textOf(session.cwd) || '—')),
                  h('span', null, '创建 ', fmtDate(session.createdAt)),
                  h('span', null, '最近活动 ', fmtRel(session.updatedAt, now)),
                  session.parentSessionId ? h('span', null, '父会话 ', h('code', null, shortId(session.parentSessionId))) : null,
                ),
                detail.error === null ? null : h('div', { className: 'sm-error-bar' }, '详情刷新失败：' + detail.error),
                h('section', { className: 'sm-thinking' },
                  h('div', { className: 'sm-thinking-head' },
                    h('div', { className: 'sm-thinking-title' },
                      h('span', null, '当前思考链'),
                      session.thinking && session.thinking.live === true
                        ? h('span', { className: 'sm-badge thinking' }, '正在思考')
                        : h('span', { className: 'sm-badge neutral' }, '最近一次'),
                      session.thinking && session.thinking.truncated
                        ? h('span', { className: 'sm-badge neutral' }, '已截断')
                        : null,
                    ),
                    h('button', {
                      type: 'button',
                      className: 'sm-btn small',
                      onClick: () => copyText(liveThinking || lastThinking),
                    }, '复制思考'),
                  ),
                  hasThinking
                    ? h('div', { className: 'sm-thinking-body', ref: thinkingRef },
                      ...history.map((block, index) => h('div', { className: 'sm-think-block', key: 'history-' + String(index) },
                        h('div', { className: 'sm-think-label' }, '第 ' + String(block.turn || 0) + ' 回合 · 第 ' + String(block.step || 0) + ' 步 · ' + fmtClock(block.at)),
                        h('pre', { className: 'sm-think-text' }, textOf(block.text)),
                      )),
                      liveThinking !== ''
                        ? h('div', { className: 'sm-think-block live' },
                          h('div', { className: 'sm-think-label' }, '正在生成 · ' + fmtClock(session.thinking.updatedAt)),
                          h('pre', { className: 'sm-think-text' }, liveThinking, h('span', { className: 'sm-cursor' }, '▍')),
                        )
                        : history.length === 0 && lastThinking !== ''
                          ? h('div', { className: 'sm-think-block' },
                            h('div', { className: 'sm-think-label' }, '最近一次思考 · ' + fmtRel(session.thinking.updatedAt, now)),
                            h('pre', { className: 'sm-think-text' }, lastThinking),
                          )
                          : null,
                    )
                    : h('div', { className: 'sm-thinking-empty' }, '这个会话还没有思考记录。'),
                ),
                h('div', { className: 'sm-grid' },
                  h(Card, { title: '预设' },
                    h('div', { className: 'sm-kv' },
                      h('dt', null, '名称'),
                      h('dd', null, session.preset && session.preset.name ? session.preset.name : '—'),
                      h('dt', null, 'ID'),
                      h('dd', null, h('code', null, session.preset && session.preset.id ? session.preset.id : '—')),
                      h('dt', null, '状态'),
                      h('dd', null, session.preset && session.preset.broken
                        ? h('span', { className: 'sm-warn' }, '加载失败：' + session.preset.broken)
                        : session.preset && session.preset.available === false
                          ? h('span', { className: 'sm-warn' }, '不在当前预设列表里')
                          : '已加载'),
                    ),
                    session.preset && session.preset.description
                      ? h('p', { className: 'sm-card-note' }, session.preset.description)
                      : null,
                    session.preset && session.preset.id
                      ? h('div', { className: 'sm-card-actions' },
                        h('button', { type: 'button', className: 'sm-btn small', onClick: loadPresetDocument }, '查看预设全文'),
                      )
                      : null,
                  ),
                  h(Card, { title: '权限' },
                    h('div', { className: 'sm-kv' },
                      h('dt', null, '权限档'),
                      h('dd', null,
                        h('span', { className: cx('sm-badge', permissionTone(session.permission && session.permission.preset)) },
                          session.permission && session.permission.preset ? session.permission.preset : '—')),
                      h('dt', null, '沙箱'),
                      h('dd', null, session.permission && session.permission.sandbox ? session.permission.sandbox : '—'),
                      h('dt', null, '审批'),
                      h('dd', null, session.permission && session.permission.approvalPolicy ? session.permission.approvalPolicy : '—'),
                      h('dt', null, '工作根'),
                      h('dd', null, h('code', null, session.permission && session.permission.workspaceRoot ? session.permission.workspaceRoot : '—')),
                    ),
                    session.permission && session.permission.additionalWritableRoots && session.permission.additionalWritableRoots.length > 0
                      ? h('div', { className: 'sm-roots' },
                        h('span', null, '额外可写：'),
                        ...session.permission.additionalWritableRoots.map((root, index) => h('code', { key: index }, root)))
                      : null,
                    session.permission && session.permission.description
                      ? h('p', { className: 'sm-card-note' }, session.permission.description)
                      : null,
                    session.permission && session.permission.source === 'derived'
                      ? h('p', { className: 'sm-card-note' }, '当前部署没有权限档服务，权限档由沙箱 + 审批推导')
                      : null,
                  ),
                  h(Card, { title: '模型' },
                    h('div', { className: 'sm-kv' },
                      h('dt', null, '路由'),
                      h('dd', null, h('code', null, modelText(session.model))),
                      h('dt', null, '回合 / 步'),
                      h('dd', null, String(session.progress && session.progress.turn ? session.progress.turn : 0) + ' / ' + String(session.progress && session.progress.step ? session.progress.step : 0)),
                      h('dt', null, '当前工具'),
                      h('dd', null, session.progress && session.progress.tool ? session.progress.tool : '—'),
                      h('dt', null, '本回合'),
                      h('dd', null, session.progress && session.progress.since && session.status === 'running' ? fmtDuration(now - session.progress.since) : '—'),
                    ),
                    tokens === null
                      ? null
                      : h('div', { className: 'sm-tokens' },
                        h('span', null, '输入 ' + compactNumber(tokens.input)),
                        h('span', null, '输出 ' + compactNumber(tokens.output)),
                        h('span', null, '缓存读 ' + compactNumber(tokens.cacheRead)),
                      ),
                    pressure === null
                      ? null
                      : h('div', { className: 'sm-pressure' },
                        h('div', { className: 'sm-pressure-head' },
                          h('span', null, '上下文'),
                          h('span', null, pressure + '% · ' + compactNumber(session.pressure.surfaceTokens) + ' / ' + compactNumber(session.pressure.contextWindow))),
                        h('div', { className: 'sm-pressure-bar' }, h('span', { style: { width: pressure + '%' } })),
                      ),
                  ),
                  h(Card, { title: '关系' },
                    session.subagent
                      ? h('div', { className: 'sm-kv' },
                        h('dt', null, '类型'),
                        h('dd', null, 'Subagent'),
                        h('dt', null, '标签'),
                        h('dd', null, session.subagent.label || '—'),
                        h('dt', null, '模式'),
                        h('dd', null, session.subagent.mode || '—'),
                      )
                      : h('div', { className: 'sm-kv' },
                        h('dt', null, '类型'),
                        h('dd', null, session.parentSessionId ? 'Subagent' : '主会话'),
                        h('dt', null, '来源'),
                        h('dd', null, session.origin || 'startup'),
                        h('dt', null, '深度'),
                        h('dd', null, String(session.delegationDepth || 0)),
                      ),
                    childSessions.length > 0
                      ? h('div', { className: 'sm-roots' },
                        h('span', null, '正在运行的子会话：'),
                        ...childSessions.map(child => h('button', {
                          key: child.id,
                          type: 'button',
                          className: 'sm-link-button',
                          onClick: () => setSelectedId(child.id),
                        }, child.displayTitle || shortId(child.id))))
                      : null,
                  ),
                ),
                h('section', { className: 'sm-timeline-wrap' },
                  h('div', { className: 'sm-section-title' }, '最近动作'),
                  session.timeline && session.timeline.length > 0
                    ? h('div', { className: 'sm-timeline' },
                      ...session.timeline.slice().reverse().map((entry, index) => h('div', { className: 'sm-timeline-row', key: 'timeline-' + String(index) },
                        h('span', { className: 'sm-timeline-time' }, fmtClock(entry.at)),
                        h('span', { className: cx('sm-timeline-kind', entry.kind) }, entry.kind),
                        h('span', { className: 'sm-timeline-label' }, entry.label),
                        entry.detail ? h('span', { className: 'sm-timeline-detail', title: entry.detail }, entry.detail) : null,
                      )),
                    )
                    : h('div', { className: 'sm-thinking-empty' }, '最近还没有动作。'),
                ),
                h('div', { className: 'sm-foot' },
                  snapshot.data && snapshot.data.generatedAt
                    ? '数据更新于 ' + fmtClock(snapshot.data.generatedAt) + ' · 只读'
                    : '只读',
                ),
              ),
          ),
        ),
        doc === null ? null : h('div', { className: 'sm-doc-overlay', onClick: () => setDoc(null) },
          h('div', { className: 'sm-doc-panel', onClick: event => event.stopPropagation() },
            h('div', { className: 'sm-doc-head' },
              h('strong', null, '预设 ' + textOf(doc.name)),
              h('button', { type: 'button', className: 'sm-btn', onClick: () => setDoc(null) }, '关闭'),
            ),
            doc.loading
              ? h('div', { className: 'sm-thinking-empty' }, '读取中…')
              : doc.error
                ? h('div', { className: 'sm-inline-error' }, doc.error)
                : h('pre', { className: 'sm-doc-body' }, doc.content),
          ),
        ),
      );
    }

    const CSS = `
.sm-page, .sm-page * { box-sizing: border-box; }
.sm-page {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.6;
}
.sm-head {
  display: flex;
  flex: none;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  padding: 24px 28px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.sm-head-title h1 { margin: 0; font-size: 20px; line-height: 28px; font-weight: 500; }
.sm-head-title p { margin: 6px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 12.5px; }
.sm-head-actions { display: flex; flex: none; align-items: center; gap: 8px; }
.sm-live-tag { display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-tertiary); font-size: 12px; margin-right: 4px; }
.sm-btn {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  border-radius: var(--dsw-radius-sm);
  padding: 5px 11px;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  white-space: nowrap;
}
.sm-btn:hover { background: var(--dsw-alias-interactive-bg-hover); }
.sm-btn.primary { background: var(--dsw-alias-button-primary-fill); border-color: transparent; color: var(--dsw-alias-label-primary-foreground); }
.sm-btn.primary:hover { background: var(--dsw-alias-button-primary-hover); }
.sm-btn.small { padding: 3px 9px; font-size: 11.5px; }
.sm-stats { display: grid; flex: none; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; padding: 16px 28px; }
.sm-stat { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-settings-card-fill); border-radius: var(--dsw-radius-md); padding: 12px 14px; min-width: 0; }
.sm-stat-label { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.sm-stat-value { font-size: 24px; line-height: 32px; font-weight: 600; }
.sm-stat-note { color: var(--dsw-alias-label-tertiary); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sm-body { display: flex; flex: 1; min-height: 0; }
.sm-list-pane { display: flex; flex: none; flex-direction: column; width: 340px; min-height: 0; border-right: 1px solid var(--dsw-alias-border-l1); }
.sm-toolbar { padding: 12px 12px 8px; }
.sm-search {
  width: 100%;
  border: 1px solid var(--dsw-alias-border-l1);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  border-radius: var(--dsw-radius-sm);
  padding: 6px 10px;
  font: inherit;
  font-size: 12.5px;
  outline: none;
}
.sm-search:focus { border-color: var(--dsw-alias-brand-primary); }
.sm-filters { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 12px 10px; }
.sm-chip { appearance: none; border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-tertiary); border-radius: 999px; padding: 3px 10px; font: inherit; font-size: 11.5px; cursor: pointer; }
.sm-chip:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.sm-chip.on { background: var(--dsw-alias-interactive-bg-active); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l1); }
.sm-list { flex: 1; min-height: 0; overflow: auto; padding: 4px 8px 18px; }
.sm-row { display: flex; width: 100%; gap: 9px; text-align: left; padding: 10px 9px; border: 1px solid transparent; border-radius: var(--dsw-radius-md); background: transparent; color: inherit; font: inherit; cursor: pointer; }
.sm-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.sm-row.selected { background: var(--dsw-alias-interactive-bg-active); border-color: var(--dsw-alias-border-l1); }
.sm-row.ended { opacity: .58; }
.sm-row-main { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: 2px; }
.sm-row-title { display: block; font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sm-row-sub { display: flex; align-items: center; gap: 5px; min-width: 0; flex-wrap: wrap; }
.sm-row-think { display: block; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; line-height: 1.45; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sm-row-workspace { color: var(--dsw-alias-label-tertiary); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 150px; }
.sm-row-right { display: flex; flex: none; flex-direction: column; align-items: flex-end; gap: 2px; }
.sm-row-phase { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.sm-row-phase.thinking, .sm-row-phase.writing, .sm-row-phase.tool, .sm-row-phase.running { color: var(--dsw-alias-brand-primary); }
.sm-row-time { font-size: 10.5px; color: var(--dsw-alias-label-tertiary); }
.sm-dot { display: inline-block; flex: none; width: 7px; height: 7px; border-radius: 50%; margin-top: 6px; background: var(--dsw-alias-state-idle-primary); }
.sm-dot.on { background: var(--dsw-alias-state-success-primary); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent); animation: sm-pulse 1.8s ease-in-out infinite; }
.sm-dot.off { background: var(--dsw-alias-label-tertiary); opacity: .5; }
@keyframes sm-pulse { 0%, 100% { opacity: 1 } 50% { opacity: .45 } }
.sm-mini-badge { display: inline-flex; align-items: center; height: 16px; padding: 0 5px; border-radius: 4px; font-size: 10px; color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 12%, transparent); white-space: nowrap; }
.sm-mini-badge.preset-pink { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); }
.sm-mini-badge.preset-amber { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 14%, transparent); }
.sm-mini-badge.preset-purple { color: var(--dsw-alias-state-business-primary); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 14%, transparent); }
.sm-mini-badge.preset-blue { color: var(--dsw-alias-link); background: color-mix(in srgb, var(--dsw-alias-link) 12%, transparent); }
.sm-mini-badge.perm-green { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); }
.sm-mini-badge.perm-red { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); }
.sm-mini-badge.perm-blue { color: var(--dsw-alias-link); background: color-mix(in srgb, var(--dsw-alias-link) 12%, transparent); }
.sm-mini-badge.perm-purple, .sm-mini-badge.sub { color: var(--dsw-alias-state-business-primary); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); }
.sm-list-empty, .sm-inline-error { padding: 18px 12px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.sm-inline-error { color: var(--dsw-alias-state-error-primary); }
.sm-error-bar { flex: none; margin: 0 28px 8px; padding: 7px 10px; border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 32%, transparent); border-radius: var(--dsw-radius-sm); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); color: var(--dsw-alias-state-error-primary); font-size: 11.5px; }
.sm-detail .sm-error-bar { margin: 0 0 8px; }
.sm-detail-pane { flex: 1; min-width: 0; overflow: auto; padding: 18px 24px 40px; }
.sm-detail { max-width: 1120px; margin: 0 auto; }
.sm-detail-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.sm-detail-title h2 { margin: 0; font-size: 17px; line-height: 24px; font-weight: 600; word-break: break-word; }
.sm-detail-badges { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
.sm-detail-actions { display: flex; flex: none; gap: 8px; }
.sm-meta { display: flex; flex-wrap: wrap; gap: 6px 18px; margin: 10px 0 18px; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; }
.sm-meta code { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.sm-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.sm-card { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-settings-card-fill); border-radius: var(--dsw-radius-md); padding: 13px 14px; min-width: 0; }
.sm-card-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 9px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; }
.sm-kv { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 4px 10px; font-size: 12px; }
.sm-kv dt { color: var(--dsw-alias-label-tertiary); }
.sm-kv dd { margin: 0; min-width: 0; word-break: break-all; }
.sm-kv code { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.sm-card-note { margin: 8px 0 0; color: var(--dsw-alias-label-tertiary); font-size: 11.5px; line-height: 1.5; }
.sm-card-actions { margin-top: 9px; }
.sm-roots { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.sm-roots code { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: var(--dsw-alias-label-secondary); }
.sm-tokens { display: flex; flex-wrap: wrap; gap: 5px 12px; margin-top: 10px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.sm-pressure { margin-top: 10px; }
.sm-pressure-head { display: flex; justify-content: space-between; gap: 8px; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.sm-pressure-bar { height: 5px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 18%, transparent); overflow: hidden; margin-top: 4px; }
.sm-pressure-bar span { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-brand-primary); }
.sm-badge { display: inline-flex; align-items: center; height: 19px; padding: 0 7px; border-radius: 5px; font-size: 10.5px; color: var(--dsw-alias-label-secondary); background: color-mix(in srgb, var(--dsw-alias-label-tertiary) 12%, transparent); }
.sm-badge.green, .sm-badge.phase-thinking, .sm-badge.phase-writing { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 13%, transparent); }
.sm-badge.red { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 13%, transparent); }
.sm-badge.blue { color: var(--dsw-alias-link); background: color-mix(in srgb, var(--dsw-alias-link) 12%, transparent); }
.sm-badge.purple, .sm-badge.sub { color: var(--dsw-alias-state-business-primary); background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 12%, transparent); }
.sm-badge.phase-running, .sm-badge.phase-tool { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 13%, transparent); }
.sm-badge.phase-idle, .sm-badge.neutral, .sm-badge.amber { color: var(--dsw-alias-label-tertiary); }
.sm-thinking { margin: 4px 0 12px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-settings-card-fill); border-radius: var(--dsw-radius-md); padding: 13px 14px; }
.sm-thinking-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 9px; }
.sm-thinking-title { display: flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.sm-thinking-body { max-height: 380px; overflow: auto; padding: 11px 12px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-markdown-code-block); }
.sm-think-block + .sm-think-block { margin-top: 14px; padding-top: 12px; border-top: 1px dashed var(--dsw-alias-border-l1); }
.sm-think-label { margin-bottom: 4px; color: var(--dsw-alias-label-tertiary); font-size: 10.5px; }
.sm-think-block.live .sm-think-label { color: var(--dsw-alias-brand-primary); }
.sm-think-text { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: var(--dsw-font-markdown-code-block-font-family); font-size: 12px; line-height: 1.68; color: var(--dsw-alias-label-secondary); }
.sm-cursor { color: var(--dsw-alias-brand-primary); animation: sm-blink 1s steps(1) infinite; }
@keyframes sm-blink { 50% { opacity: 0 } }
.sm-thinking-empty { padding: 14px 2px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.sm-section-title { margin: 20px 0 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; }
.sm-timeline { border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-settings-card-fill); border-radius: var(--dsw-radius-md); padding: 4px 14px; }
.sm-timeline-row { display: flex; align-items: baseline; gap: 9px; padding: 7px 0; border-bottom: 1px dashed var(--dsw-alias-border-l1); font-size: 11.5px; }
.sm-timeline-row:last-child { border-bottom: 0; }
.sm-timeline-time { flex: none; width: 58px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.sm-timeline-kind { flex: none; width: 48px; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sm-timeline-kind.tool, .sm-timeline-kind.reply { color: var(--dsw-alias-brand-primary); }
.sm-timeline-label { flex: none; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sm-timeline-detail { flex: 1; min-width: 0; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sm-foot { margin-top: 14px; color: var(--dsw-alias-label-tertiary); font-size: 10.5px; text-align: right; }
.sm-warn { color: var(--dsw-alias-state-warn-primary); }
.sm-link-button { appearance: none; border: 0; background: transparent; color: var(--dsw-alias-link); font: inherit; font-size: 11.5px; padding: 0; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.sm-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%; min-height: 280px; color: var(--dsw-alias-label-tertiary); text-align: center; }
.sm-empty-mark { font-size: 34px; opacity: .5; }
.sm-empty-title { margin-top: 8px; color: var(--dsw-alias-label-secondary); font-size: 14px; }
.sm-empty-text { margin-top: 4px; font-size: 12px; }
.sm-doc-overlay { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: 32px; background: var(--dsw-alias-bg-mask-photo); }
.sm-doc-panel { display: flex; flex-direction: column; width: min(760px, 100%); max-height: 82vh; border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-overlay); box-shadow: var(--dsw-shadow-lv2); overflow: hidden; }
.sm-doc-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.sm-doc-body { flex: 1; min-height: 0; margin: 0; overflow: auto; padding: 14px 16px; white-space: pre-wrap; word-break: break-word; font-family: var(--dsw-font-markdown-code-block-font-family); font-size: 11.5px; line-height: 1.65; color: var(--dsw-alias-label-secondary); }
@media (max-width: 1100px) {
  .sm-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .sm-grid { grid-template-columns: 1fr; }
}
@media (max-width: 820px) {
  .sm-page { overflow: auto; }
  .sm-head { flex-wrap: wrap; padding: 18px 18px 12px; }
  .sm-stats { padding: 12px 18px; }
  .sm-body { flex-direction: column; }
  .sm-list-pane { width: 100%; max-height: 42vh; border-right: 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
  .sm-detail-pane { overflow: visible; padding: 16px 18px 28px; }
}
`;

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style');
          style.dataset.plugin = PACKAGE;
          style.dataset.pluginCss = PACKAGE + '/session-manager.css';
          style.textContent = CSS;
          document.head.appendChild(style);
          return () => style.remove();
        }, 'session-manager: styles');

        const openSession = id => {
          try {
            const workspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null;
            if (workspace !== null && workspace !== undefined && typeof workspace.openSession === 'function') {
              void workspace.openSession(id);
            }
          } catch {
            /* opening is a convenience; the dashboard still works without it */
          }
        };

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          inject: () => ({ openSession }),
        }, SessionManagerPage));

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 15,
          label: () => '会话管理',
        }, SessionManagerIcon));
      },
    };
  },
});
