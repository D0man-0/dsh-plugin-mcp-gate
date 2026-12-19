/**
 * MCP gate: keeps one or more tool sets hidden until they are opened, and
 * starts an MCP server only while some chat has it open.
 *
 * Tool sets are per chat (Session). A server with an `mcp` definition is
 * started on demand through the Host's `ctx.mcpManager`: as soon as one live
 * chat opens it the server is registered, and when the last such chat closes
 * it the server is stopped. Entries without an `mcp` definition (for example a
 * tool owned by another plugin) are only masked.
 *
 * Masking never touches the tool owner: for each configured prefix the plugin
 * applies an agent-scoped `ctx.tools.restrict({ deny })` over the globally
 * registered names, and lifts that mask while the server is open for that
 * agent's chat.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Stable Cordis plugin name. */
export const name = 'mcp-gate'

/** The gate needs the tool registry, the live agents, the Web connection, and the MCP manager. */
export const inject = ['tools', 'agents', 'connection', 'mcpManager']

/** Absolute Fetch paths (the browser calls them without the leading slash). */
const STATUS_PATH = '/api/mcp-gate/status'
const TOGGLE_PATH = '/api/mcp-gate/toggle'

/** On-disk state format version and the longest Session id accepted from a client. */
const STATE_VERSION = 1
const MAX_CHAT_ID_LENGTH = 256

/** Fields copied into a manager entry; `serverName` and `failOnStartupError` are the client's own. */
const MCP_FIELDS = [
  'command', 'args', 'env', 'cwd', 'url', 'headers',
  'startupTimeoutMs', 'toolCallTimeoutMs', 'closeTimeoutMs', 'reconnect',
]

/**
 * Keep only the manager's entry fields from a configured `mcp` block.
 * @param {unknown} value - configured block.
 * @returns {Record<string, unknown> | undefined} a manager entry, or undefined when not startable.
 */
function pickMcp(value) {
  if (value === null || typeof value !== 'object') return undefined
  const transport = value.transport === 'stdio' || value.transport === 'streamable-http' ? value.transport : ''
  if (transport === '') return undefined
  const entry = { transport }
  for (const field of MCP_FIELDS) {
    if (value[field] !== undefined) entry[field] = value[field]
  }
  return entry
}

/**
 * Normalize the configured server list.
 * @param {unknown} config - row configuration.
 * @returns {{ key: string, prefix: string, label: string, tool: string, description: string, mcp?: Record<string, unknown> }[]} servers.
 */
function normalizeServers(config) {
  const raw = config && typeof config === 'object' && config.servers && typeof config.servers === 'object'
    ? config.servers
    : {}
  const entries = Object.entries(raw)
  return entries
    .filter(([key]) => typeof key === 'string' && key.length > 0)
    .map(([key, value]) => {
      const entry = value && typeof value === 'object' ? value : {}
      const prefix = typeof entry.prefix === 'string' && entry.prefix.length > 0
        ? entry.prefix
        : `mcp__${key}__`
      const label = typeof entry.label === 'string' && entry.label.length > 0 ? entry.label : key
      const tool = typeof entry.tool === 'string' && entry.tool.length > 0 ? entry.tool : key
      const mcp = pickMcp(entry.mcp)
      const description = typeof entry.description === 'string' && entry.description.length > 0
        ? entry.description
        : mcp !== undefined
          ? `Turn the ${label} MCP tools on or off for this chat. The server is not running until a chat opens it: `
            + `action "on" starts it and the tools appear once it connects, "off" hides them again and stops the server `
            + `when no chat keeps it open, "status" reports the state and tool count.`
          : `Turn the ${label} tools on or off for this chat. Tools named ${prefix}* are hidden by default: `
            + `call this with action "on" before using them, then they are usable from the next step. `
            + 'Call with action "off" when finished so their schemas stop being sent.'
      return { key, prefix, label, tool, description, ...mcp === undefined ? {} : { mcp } }
    })
}

/**
 * Compare two name sets.
 * @param {Set<string>} left - first set.
 * @param {Set<string>} right - second set.
 * @returns {boolean} whether both hold the same names.
 */
function sameNames(left, right) {
  if (left.size !== right.size) return false
  for (const entry of left) if (!right.has(entry)) return false
  return true
}

/**
 * Resolve the state file under the DSH home directory.
 * @returns {string} absolute path.
 */
function stateFile() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  return path.join(home, 'mcp-gate', 'state.json')
}

/**
 * Mount the gate.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {{ servers?: Record<string, { prefix?: string, label?: string, tool?: string, description?: string, mcp?: Record<string, unknown> }> }} [config] - row configuration.
 */
export function apply(ctx, config = {}) {
  const servers = normalizeServers(config)
  /** @type {Map<string, Map<string, boolean>>} chat Session id -> open servers. */
  const chats = new Map()
  /** @type {Map<object, Map<string, { deny: Set<string>, lift?: () => void }>>} */
  const agents = new Map()
  /** @type {Map<string, () => void>} server key -> mcpManager registration disposer. */
  const running = new Map()
  /** @type {Map<string, number>} server key -> last observed tool count (survives stopped servers). */
  const totals = new Map()
  let syncing = false
  let resync = false

  // Restore the remembered per-chat switches; a missing or malformed file just
  // starts every chat closed, and no server starts until a chat opens it.
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    if (raw && raw.version === STATE_VERSION && raw.sessions && typeof raw.sessions === 'object') {
      for (const [chatId, entry] of Object.entries(raw.sessions)) {
        if (typeof chatId !== 'string' || chatId.length === 0 || entry === null || typeof entry !== 'object') continue
        const map = new Map()
        for (const server of servers) {
          if (entry[server.key] === true) map.set(server.key, true)
        }
        if (map.size > 0) chats.set(chatId, map)
      }
      if (raw.totals && typeof raw.totals === 'object') {
        for (const [key, value] of Object.entries(raw.totals)) {
          if (Number.isInteger(value) && value > 0) totals.set(key, value)
        }
      }
    }
  } catch {
    // No state yet (or it cannot be read): every chat starts closed.
  }

  /** Write the current per-chat state; failures are logged and never break a toggle. */
  function persist() {
    try {
      const file = stateFile()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const sessions = {}
      for (const [chatId, map] of chats) {
        const entry = {}
        for (const server of servers) {
          if (map.get(server.key) === true) entry[server.key] = true
        }
        if (Object.keys(entry).length > 0) sessions[chatId] = entry
      }
      const remembered = {}
      for (const server of servers) {
        const value = totals.get(server.key)
        if (Number.isInteger(value) && value > 0) remembered[server.key] = value
      }
      fs.writeFileSync(file, JSON.stringify({ version: STATE_VERSION, sessions, totals: remembered }, null, 2))
    } catch (error) {
      ctx.logger?.warn?.(`mcp-gate: cannot persist state: ${String(error)}`)
    }
  }

  /**
   * Accept only a plausible Session id from a client.
   * @param {unknown} value - raw query or body value.
   * @returns {string} the id, or '' when unusable.
   */
  function normalizeChatId(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CHAT_ID_LENGTH) return ''
    return value
  }

  /**
   * Resolve the chat a live agent belongs to. A subagent Session walks up to
   * the ordinary chat that created it, so one chat has one switch state.
   * @param {object | undefined} agent - live agent.
   * @returns {string} chat Session id, or '' without an agent identity.
   */
  function chatIdOf(agent) {
    let id = typeof agent?.id === 'string' ? agent.id : ''
    for (let depth = 0; depth < 16 && id.length > 0; depth += 1) {
      const owner = ctx.agents.get(id)
      const header = owner?.session?.header
      if (header === undefined || header === null) break
      if (header.origin !== 'subagent') break
      if (typeof header.parentSession !== 'string' || header.parentSession.length === 0) break
      id = header.parentSession
    }
    return id
  }

  /**
   * Whether a server is open for one chat.
   * @param {string} chatId - chat Session id.
   * @param {string} key - server key.
   * @returns {boolean} open state.
   */
  function isOpen(chatId, key) {
    return chats.get(chatId)?.get(key) === true
  }

  /**
   * Set one server's open state for one chat and remember it.
   * @param {string} chatId - chat Session id.
   * @param {string} key - server key.
   * @param {boolean} value - open state.
   */
  function setOpen(chatId, key, value) {
    if (chatId.length === 0) return
    const map = chats.get(chatId)
    if (value === true) {
      if (map?.get(key) === true) return
      if (map !== undefined) {
        map.set(key, true)
      } else {
        chats.set(chatId, new Map([[key, true]]))
      }
      persist()
      return
    }
    if (map === undefined || map.get(key) !== true) return
    map.delete(key)
    if (map.size === 0) chats.delete(chatId)
    persist()
  }

  /**
   * Visible definitions for one agent scope, or the global view.
   * @param {object} [agent] - live agent, omitted for the global view.
   * @returns {{ name?: unknown }[]} definitions.
   */
  function definitions(agent) {
    try {
      return agent === undefined ? ctx.tools.definitions() : ctx.tools.definitions(agent)
    } catch {
      return []
    }
  }

  /**
   * Count registered names under one prefix.
   * @param {string} prefix - tool-name prefix.
   * @returns {number} matching tool count.
   */
  function count(prefix) {
    let total = 0
    for (const definition of definitions()) {
      if (String(definition?.name).startsWith(prefix)) total += 1
    }
    return total
  }

  /**
   * Remember the tool count of every running set so the header menu can keep
   * showing it while the server is stopped (stopped servers register no tools).
   */
  function refreshTotals() {
    let changed = false
    for (const server of servers) {
      const live = count(server.prefix)
      if (live <= 0) continue
      // Tools can appear and disappear while a server is still connecting or
      // shutting down; only a connected manager entry has a stable count.
      if (server.mcp !== undefined && serverState(server.key) !== 'connected') continue
      if (totals.get(server.key) !== live) {
        totals.set(server.key, live)
        changed = true
      }
    }
    if (changed) persist()
  }

  /**
   * Runtime state of one startable server: off, or the manager's connection state.
   * @param {string} key - server key.
   * @returns {string} state label.
   */
  function serverState(key) {
    if (running.has(key) !== true) return 'off'
    try {
      const entry = ctx.mcpManager.list().find(view => view.name === key)
      return entry?.status?.state ?? 'connecting'
    } catch {
      return 'connecting'
    }
  }

  /**
   * Whether any live agent's chat has this server open.
   * @param {string} key - server key.
   * @returns {boolean} wanted.
   */
  function anyChatOpen(key) {
    for (const agent of agents.keys()) {
      if (isOpen(chatIdOf(agent), key) === true) return true
    }
    return false
  }

  /** Start the servers some chat wants and stop the ones none wants any more. */
  function reconcile() {
    for (const server of servers) {
      if (server.mcp === undefined) continue
      const want = anyChatOpen(server.key)
      const stop = running.get(server.key)
      if (want && stop === undefined) {
        try {
          const dispose = ctx.mcpManager.register(server.key, { ...server.mcp })
          running.set(server.key, dispose)
        } catch (error) {
          ctx.logger?.warn?.(`mcp-gate: cannot start ${server.key}: ${String(error)}`)
        }
        continue
      }
      if (!want && stop !== undefined) {
        running.delete(server.key)
        try {
          stop()
        } catch (error) {
          ctx.logger?.warn?.(`mcp-gate: cannot stop ${server.key}: ${String(error)}`)
        }
      }
    }
  }

  /**
   * Bring one agent's masks in line with its chat's open state and the live tool set.
   * The mask always names exactly the globally registered tools under the prefix,
   * so a stopped or reconnected server never leaves a stale name behind.
   * @param {object} agent - live agent.
   */
  function syncAgent(agent) {
    let masks = agents.get(agent)
    if (masks === undefined) {
      masks = new Map()
      agents.set(agent, masks)
    }
    const chatId = chatIdOf(agent)
    const registered = definitions()
    for (const server of servers) {
      const mask = masks.get(server.key)
      if (isOpen(chatId, server.key) === true) {
        mask?.lift?.()
        masks.set(server.key, { deny: new Set() })
        continue
      }
      const names = new Set()
      for (const definition of registered) {
        const name = String(definition?.name)
        if (name.startsWith(server.prefix)) names.add(name)
      }
      if (names.size === 0) {
        if (mask?.lift !== undefined) mask.lift()
        masks.set(server.key, { deny: new Set() })
        continue
      }
      if (mask?.lift !== undefined && sameNames(names, mask.deny)) {
        mask.deny = names
        continue
      }
      try {
        mask?.lift?.()
        const lift = agent.ctx.tools.restrict({ deny: [...names] })
        masks.set(server.key, { deny: names, lift })
      } catch (error) {
        ctx.logger?.warn?.(`mcp-gate: ${String(error)}`)
      }
    }
  }

  /** Re-sync every known agent once per change. */
  function syncAll() {
    if (syncing) {
      resync = true
      return
    }
    syncing = true
    try {
      do {
        resync = false
        for (const agent of agents.keys()) syncAgent(agent)
      } while (resync)
    } finally {
      syncing = false
    }
  }

  /**
   * Build the status payload for one chat.
   * @param {string} chatId - chat Session id.
   * @returns {{ session: string, servers: { key: string, label: string, prefix: string, open: boolean, total: number, visible: number, startable: boolean, state: string }[] }} payload.
   */
  function statusPayload(chatId) {
    refreshTotals()
    return {
      session: chatId,
      servers: servers.map(server => {
        // A stopped server registers no tools; report its last observed count
        // so the menu keeps showing "0 of N" instead of dropping the number.
        const live = count(server.prefix)
        const remembered = totals.get(server.key) ?? 0
        const isOpenNow = isOpen(chatId, server.key)
        return {
          key: server.key,
          label: server.label,
          prefix: server.prefix,
          open: isOpenNow,
          total: live,
          visible: isOpenNow ? live : 0,
          remembered,
          connected: live > 0,
          startable: server.mcp !== undefined,
          state: server.mcp === undefined ? 'static' : serverState(server.key),
        }
      }),
    }
  }

  /**
   * JSON response with no caching.
   * @param {unknown} value - body.
   * @param {number} [status] - HTTP status.
   * @returns {Response} response.
   */
  function json(value, status = 200) {
    return Response.json(value, {
      status,
      headers: {
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    })
  }

  ctx.on('agent/created', ({ agent }) => {
    syncAgent(agent)
    reconcile()
  })
  ctx.on('agent/disposed', ({ agent }) => {
    agents.delete(agent)
    reconcile()
  })
  ctx.on('tools/change', () => {
    refreshTotals()
    syncAll()
  })

  for (const server of servers) {
    ctx.tools.register({
      name: server.tool,
      description: server.description,
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['on', 'off', 'status'],
            description: `"on" reveals the ${server.label} tools in this chat, "off" hides them again, "status" reports the current state.`,
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        const action = String(args?.action ?? '').trim().toLowerCase()
        if (action !== 'on' && action !== 'off' && action !== 'status') {
          return `${server.tool}: pass action "on", "off", or "status".`
        }
        const chatId = chatIdOf(exec?.agent)
        if (chatId.length === 0) {
          return `${server.label}: this call has no chat context; call it from a chat turn.`
        }
        if (action !== 'status') {
          setOpen(chatId, server.key, action === 'on')
          reconcile()
          syncAll()
        }
        const startable = server.mcp !== undefined
        const total = count(server.prefix)
        const isOpenNow = isOpen(chatId, server.key)
        if (action === 'on') {
          return startable
            ? `${server.label} tools are ON for this chat: starting the server; the ${total} ${server.prefix}* tools are usable once it connects.`
            : `${server.label} tools are ON for this chat: ${total} ${server.prefix}* tools are usable from the next step.`
        }
        if (action === 'off') {
          return startable
            ? `${server.label} tools are OFF for this chat: schemas are no longer sent; the server stops once no chat keeps it open.`
            : `${server.label} tools are OFF for this chat: their schemas are no longer sent.`
        }
        const state = startable ? serverState(server.key) : 'static'
        return `${server.label} tools are ${isOpenNow ? 'ON' : 'OFF'} for this chat; server: ${state}; ${total} ${server.prefix}* tools in the set.`
      },
    })
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: STATUS_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const chatId = normalizeChatId(new URL(request.url).searchParams.get('session'))
      if (chatId.length === 0) return json({ error: 'missing-session' }, 400)
      return json(statusPayload(chatId))
    },
  }), 'mcp-gate: status route')

  ctx.effect(() => ctx.connection.fetch.register({
    path: TOGGLE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body = {}
      try {
        body = await request.json()
      } catch {
        body = {}
      }
      const chatId = normalizeChatId(body?.session)
      if (chatId.length === 0) return json({ error: 'missing-session' }, 400)
      const key = String(body?.server ?? '')
      if (servers.some(server => server.key === key) !== true) return json({ error: 'unknown-server', server: key }, 400)
      const requested = body?.open
      setOpen(chatId, key, typeof requested === 'boolean' ? requested : isOpen(chatId, key) !== true)
      reconcile()
      syncAll()
      return json(statusPayload(chatId))
    },
  }), 'mcp-gate: toggle route')

  // A restriction lives on the agent scope, and unloading this plugin does not
  // dispose agent-scope registrations by itself: without this effect, a removed
  // or reloaded gate would leave deny masks behind that keep masking tools for
  // every later gate. Lift every mask and stop every started server on unload.
  ctx.effect(() => () => {
    for (const stop of running.values()) {
      try {
        stop()
      } catch (error) {
        ctx.logger?.warn?.(`mcp-gate: cannot stop server: ${String(error)}`)
      }
    }
    running.clear()
    for (const masks of agents.values()) {
      for (const mask of masks.values()) {
        mask.lift?.()
        mask.lift = undefined
      }
    }
    agents.clear()
  }, 'mcp-gate: masks and servers')

  // Agents created before this plugin loaded (HMR, late mount) are gated too.
  for (const agent of ctx.agents.list()) syncAgent(agent)
  reconcile()
}
