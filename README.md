# dsh-session-manager

<p align="center">
  <img src="https://img.shields.io/badge/English-4C8DFF?style=for-the-badge" alt="English">
  <a href="README.zh-CN.md"><img src="https://img.shields.io/badge/%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-FF6B6B?style=for-the-badge" alt="简体中文"></a>
</p>

An unofficial [Cordis](https://github.com/cordiverse/cordis) plugin for **DeepSeek Harness (DSH)**: a read-only live **Session dashboard** that shows every open Session in the current DSH process — its Agent preset, effective permission, model route, reasoning chain and recent actions.

Not affiliated with DeepSeek.

- Live Sessions (plus Sessions disposed in the last ~5 minutes), with presets, permissions, model route, token/context usage, parent/subagent relations, live reasoning and a recent-action timeline.
- Read-only: never writes to a Session, never appends events, never changes presets or permissions; the only Session-navigation action opens an existing Session through DSH's own workspace API.
- Three GET routes on DSH's authenticated Connection `/api` bridge, so only the local owner window can read them.
- Optional-service tolerant: missing DSH services do not break startup; if the permission-preset service is unavailable, the permission label is derived from the sandbox and approval policies and marked as derived.
- No runtime dependencies and no network access.

![Session Manager panel](screenshot.png)

The screenshot uses demo data. The dashboard UI is currently in Chinese.

## Interface

- Sidebar entry **会话管理** (Session Manager), next to the other main panels.
- Top stats: live Sessions / running / idle / subagents.
- Left list: one row per live (or recently ended) Session with title, preset, permission label, workspace path, status and a thinking preview; search and filters for all / running / idle / subagent / just ended.
- Right detail:
  - **Current reasoning chain**: live reasoning while a model call is in flight, plus recent reasoning blocks when idle.
  - **Preset**: preset id, name, description from `agentPresets`, with an optional full preset document viewer.
  - **Permission**: permission preset, effective sandbox, approval policy, workspace root and extra writable roots.
  - **Model**: provider / model / reasoning effort, turn / step, token usage and context pressure.
  - **Relations**: main Session or Subagent, parent Session, running child Sessions.
  - **Recent actions**: turn / step / tool / reply / message timeline.

## Data sources

The host half (`index.js`) registers three read-only GET routes on the Connection bridge:

| Route | Content |
| --- | --- |
| `GET /api/session-manager/sessions` | Live Sessions plus compact previews and recently ended rows |
| `GET /api/session-manager/session?id=…` | One Session with its full live reasoning and timeline |
| `GET /api/session-manager/preset?name=…` | One Agent preset document (read-only) |

The host reads these DSH services and events. Every service is optional; missing ones just produce an empty or derived field:

- `agents.list()`: live Agent registry.
- `agentPresets.presetForSession()` / `list()` / `readDocument()`: presets.
- `permissionPresets.current()` / `optionOf()` / `resolve()`: permission presets.
- `sandboxPolicy.resolve({ session })`: effective sandbox mode, workspace root, extra writable roots.
- `sessionProjections.checkpoint()`: title, model selection, token usage, context pressure, subagent identity, list metadata.
- `agent/assistant-stream`: live reasoning / text / tool-call deltas.
- `session/event`: committed turn / step / tool / reply events for the timeline and recent reasoning.
- `agent/status`, `agent/created`, `agent/disposed`: running state and the live roster.

To keep polling small, the host keeps only recent reasoning blocks and actions and caps every text field (roughly 24k characters per reasoning block, 10 history blocks, 60 timeline entries, 240-character list previews). The list returns only a thinking preview; full text is returned by the detail route.

## Read-only guarantees

- Does not call any Session-writing API, append events, or change presets or permissions.
- The dashboard never creates, resumes or closes a Session in the background: the host only reads `ctx.agents.list()` and projections/events; the only action that opens a Session is the **打开会话** button, which calls DSH's own `uiWorkspace.openSession(id)`.
- Routes are registered on the local Connection bridge; non-owner Peers receive 403 from DSH, the same authentication used by the other local plugin routes.

## Requirements

| Part | Required | Notes |
| --- | --- | --- |
| DSH | yes | A 0.2.x profile with the Connection `/api` bridge and the UI layout/sidebar plugin slots; tested with DSH 0.2.2-rc.1 |
| Node.js | yes | 22 or newer; the host half runs inside DSH |
| Runtime dependencies | no | none |

## Install

### 1. Get the code

```sh
git clone https://github.com/SDCS-Zyx/dsh-session-manager.git
```

Anywhere on disk is fine. Do not copy it into the DSH application directory: this is a userland profile bundle.

### 2. Register the bundle in your profile

Edit the profile package file, for example `~/.dsh/profiles/desktop/package.json`
(`%USERPROFILE%\.dsh\profiles\desktop\package.json` on Windows):

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-session-manager"
      ]
    }
  },
  "dependencies": {
    "dsh-session-manager": "link:/absolute/path/to/dsh-session-manager"
  }
}
```

Keep the entries already listed; add the two lines above. The bundle patch inserts the `session-manager` row automatically. If you prefer a manual patch entry, see `cordis.patch.example.yml`.

### 3. Restart DSH

Open **会话管理** in the sidebar. If the entry never appears, check that the package name is spelled the same in `dependencies`, `dsh.profile.bundles` and the patch row, then restart DSH again.

## Permission derivation

If this deployment does not mount the `permissionPresets` service — for example, when the shell executor is unconfined and the permission-presets plugin refuses to register — the panel derives the permission label from `sandboxPolicy.resolve()` plus the approval policy (`read-only`, `workspace-write`, `danger-full-access`, or `custom`). The card notes that the label was derived. With the normal DSH execution setup the real permission preset is shown.

## Privacy and security

The dashboard displays sensitive local data: Session titles, workspace paths, reasoning text, user-message previews, assistant answers, tool names and tool arguments. The plugin makes no outbound network calls and only answers GET requests on DSH's authenticated Connection bridge; treat the panel as local-owner-only.

## Limits

- Only **live Sessions** (plus recently ended ones for about 5 minutes) are listed. Archived/historical Sessions stay in DSH's own session browser.
- Sessions opened in the GUI have no idle timeout: they stay in the process's Agent registry until DSH restarts, so the panel keeps listing them. "Recently ended" rows only apply to Sessions that were actually disposed.
- Sessions in separate DSH processes (some gateway/headless lanes) do not appear here. Short-lived Sessions that run in this process appear while alive and then for about 5 minutes after disposal.
- Reasoning appears only when the model returns reasoning blocks. After a restart, an idle Session's recent reasoning comes from the last ~500 committed events; full history is not rebuilt.
- Text fields are capped to keep polling small; long reasoning is truncated and marked.
- The dashboard UI is currently Chinese only.
- The plugin relies on DSH's internal Session services and events (including `agent/assistant-stream`, `session/event` and `sessionProjections`); future DSH versions may change these shapes and require an update.

## Development

```sh
npm test                  # node test-host.mjs
node test-host.mjs        # host routes, event folding, permission derivation, retention
node --check index.js     # syntax check
node --check client.js    # syntax check
```

The test script is plain Node with no dependencies. CI runs it on Node 22 and 24.

## Links

| Part | Link |
| --- | --- |
| DSH / Cordis | [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [Cordis](https://github.com/cordiverse/cordis) |

## License

MIT.
