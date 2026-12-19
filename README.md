<div align="center">

<img src="icon.svg" alt="MCP tool gate icon" height="72" />

# MCP tool gate for DeepSeek Harness

Keep tool sets out of the model's context until a chat needs them — and start MCP servers only while at least one chat has them open.

![License: MIT](https://img.shields.io/badge/license-MIT-yellow.svg)
![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-3c873a)

English · [Русский](README.ru.md)

[Features](#features) · [Requirements](#requirements) · [Installation](#installation) · [Configuration](#configuration) · [Using the gate](#using-the-gate) · [How it works](#how-it-works) · [Routes](#routes) · [Limitations](#limitations)

</div>

## Overview

DeepSeek Harness (DSH) registers every tool of every enabled MCP server into each model request. That is fine for one small server, but a handful of servers can dominate the prompt with tool schemas a given turn will never use — and each `dsh-mcp-client` row starts its server process at boot whether or not the chat needs it.

**MCP tool gate** inverts that: tool sets are hidden per chat until opened, and an MCP server is started on demand and stopped when the last chat that opened it closes.

## Features

- **Per-chat switches** — each chat has its own set of enabled tool sets; opening a set in one chat does not open it in another.
- **On-demand servers** — an entry with an `mcp` block is registered with the Host's `ctx.mcpManager` only while some live chat has it open, then disposed. Nothing starts at boot.
- **Two kinds of entries** — MCP servers (started and masked) or tool sets owned by other plugins (masked only).
- **Session header menu** — one `MCP` button opens a compact list with a switch, a state and a tool count per entry.
- **Model-side gate tools** — one small tool per entry (`on` / `off` / `status`) so the agent can open what it needs itself.
- **Subagent inheritance** — a subagent's session resolves to the chat that created it.
- **Persistent** — per-chat switches are remembered across restarts; servers still start only when a chat with an open switch becomes live.
- **No build, no dependencies** — plain ESM; only services bundled with DSH.

## Requirements

- DeepSeek Harness with the Desktop/Web UI bundle (`@deepseek-ai/dsh-web-app`), which provides `ctx.mcpManager`. The plugin injects `tools`, `agents`, `connection` and `mcpManager`.
- Node.js 20+ (the runtime DSH already uses).
- The MCP server executable(s) you configure must be installed and reachable from the DSH process.

## Installation

The bundle ships without any servers configured. Install it, then tell it which tool sets to gate.

1. Clone or download this repository.
2. In DSH open **Plugins → Add plugin** and enter `https://github.com/D0man-0/dsh-plugin-mcp-gate` (or the absolute path to your clone), then install and enable the bundle.
3. Add the configuration below to your profile's `cordis.patch.yml` (the user patch layer of the profile where you want the gate, e.g. `~/.dsh/profiles/<profile>/cordis.patch.yml`).
4. Refresh the DSH Web UI if the `MCP` button is not visible yet.

> [!NOTE]
> The bundle patch only inserts the `mcp-gate` row (`- id: mcp-gate`). It intentionally contains no server definitions, so with an empty `servers` map the menu opens with an empty list and nothing is gated.

## Configuration

The row id is `mcp-gate`. Add an id-targeted patch to your profile's `cordis.patch.yml`:

```yaml
- id: mcp-gate
  config:
    servers:
      filesystem:
        label: Filesystem
        prefix: 'mcp__filesystem__'
        tool: 'filesystem'
        mcp:
          transport: stdio
          command: npx
          args: ['-y', '@modelcontextprotocol/server-filesystem', './data']
```

The key under `servers` is the entry key. For an entry with `mcp`, it must equal the MCP `serverName`, because the tools are matched by prefix.

### Entry fields

| Field | Default | Meaning |
|---|---|---|
| `label` | entry key | Name shown in the header menu and in the gate tool description. |
| `prefix` | `mcp__<key>__` | Every tool whose name starts with this prefix belongs to the entry. Set it to a full tool name to gate a single tool. |
| `tool` | entry key | Name of the gate tool the agent calls (`<tool> { "action": "on" }`). |
| `description` | generated | Replaces the generated gate-tool description. |
| `mcp` | — | When present, the gate starts and stops the server through `ctx.mcpManager`. When omitted, the entry is only masked. |

### `mcp` fields

These are passed to `ctx.mcpManager.register(name, entry)` and validated by DSH's MCP manager:

| Field | Meaning |
|---|---|
| `transport` | `stdio` or `streamable-http` (required). |
| `command`, `args`, `env`, `cwd` | stdio transport: executable, arguments, extra environment, working directory. |
| `url`, `headers` | `streamable-http` transport: endpoint and request headers. |
| `startupTimeoutMs`, `toolCallTimeoutMs`, `closeTimeoutMs` | Timeout budgets. |
| `reconnect` | Reconnect policy passed to the MCP client. |

> [!IMPORTANT]
> Do not also mount a static `@deepseek-ai/dsh-mcp-client` row for the same `serverName`. The manager rejects a duplicate name, and the gate logs a warning instead of starting the server.

An entry without `mcp` can gate tools owned by another plugin, for example:

```yaml
      deploy:
        label: Deploy guard
        prefix: 'deploy_'
```

Here the gate only masks `deploy_*` tools; it starts nothing, and the owning plugin's lifecycle is unchanged.

## Using the gate

### Session header menu

The `MCP` button in the Session header (top right, before the session menu) opens a list built from the configuration. Each row shows the entry label, its switch, and either the tool count (`visible of total`) or `starting…` while the server connects. The total is remembered from the last time the server was connected, so a stopped server still shows `0 of 59`; an entry that has never connected shows `—`. Switching a row changes the state for the current chat only.

### Gate tools

Every entry registers one model-facing tool named `<tool>` with the parameters:

| Action | Effect |
|---|---|
| `on` | Opens the entry for the calling chat; starts the server if the entry has `mcp`. |
| `off` | Closes it; stops the server when no live chat keeps it open. |
| `status` | Reports whether the entry is open for this chat, the server state and the tool count. |

Because the tools are hidden while their entry is closed, the agent can open a set itself when you ask for something that needs it.

## How it works

- **Masking.** For every configured prefix the plugin applies an agent-scoped `ctx.tools.restrict({ deny })` naming the globally registered tools under that prefix. An open chat has its mask lifted; other chats keep theirs. The deny list is recomputed on `tools/change`, so a stopped or reconnected server never leaves stale names behind.
- **Starting.** Entries with `mcp` are kept in a per-server registration on `ctx.mcpManager`. On every toggle, agent create/dispose and plugin load the gate reconciles: if any live agent's chat has the entry open, `register()` starts the server; if none does, the registration is disposed and the server stops.
- **Per chat.** State lives in a map keyed by Session id. A subagent's Session resolves to its parent chat by walking `session.header.parentSession` while the header's `origin` is `subagent`, so delegated work shares the chat's switches.
- **Persistence.** State is written to `$DSH_HOME/mcp-gate/state.json` (default `~/.dsh/mcp-gate/state.json`). On start the map is restored; servers are not started until a chat with an open switch has a live agent.
- **Cleanup.** On unload the plugin lifts every mask it registered and disposes every manager registration it created, so a disabled or removed gate does not leave tool sets hidden or servers running.

## Routes

The Web UI talks to the Host through two exact Fetch routes on the authenticated Connection; only the owner page reaches them.

| Route | Description |
|---|---|
| `GET /api/mcp-gate/status?session=<id>` | `{ session, servers: [{ key, label, prefix, open, total, visible, remembered, connected, startable, state }] }` |
| `POST /api/mcp-gate/toggle` | Body `{ "session": "<id>", "server": "<key>", "open": true }` (`open` optional to flip) |

`state` is `off` while no server is registered, the MCP manager's state while it is (`connecting`, `connected`, `reconnecting`, `failed`, …), or `static` for entries without `mcp`. `connected` is true while the entry's tools are registered, `total` is the registered count right now (0 while the server is stopped), `remembered` is the last count observed while it was connected (what the menu shows for a stopped entry), and `visible` is the count the model can see (live total when open, else 0).

## Limitations

- Tools become usable in the step *after* the switch is flipped or the server finishes connecting, because a step's tool set is fixed when it starts.
- There is no "open everything" control.
- Masking only affects the agent's tool view; it is not a permission system. A tool that is open stays callable regardless of the sandbox, and an entry whose prefix does not match any tool is never gated.
- The header menu polls every 4 seconds; the gate tools see a change immediately.
- Disabling the bundle removes the mask and stops the servers the gate started. Other plugins' tool sets remain registered unless their owning plugin is disabled.
- The state file keeps entries for deleted sessions until you delete it.

## Repository layout

| File | Role |
|---|---|
| `index.js` | Host plugin: per-chat state, masks, manager registrations, routes, gate tools. |
| `client.js` | Web client: Session header button and menu. |
| `cordis.patch.yml` | Inserts the `mcp-gate` row; contains no server configuration. |
| `package.json` | DSH bundle manifest (`dsh.bundle.patch`, `dsh.client`); package name `dsh-plugin-mcp-gate`. |
| `locale/en.json`, `locale/ru.json` | Plugin Manager metadata. |
| `icon.svg` | Plugin icon. |

Check syntax with `node --check index.js` and `node --check client.js`.
