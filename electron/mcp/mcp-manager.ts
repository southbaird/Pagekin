import { parseJsonOrUndefined } from '../../src/shared/ignore-failure'
import { startProtocolCall } from '../services/protocol-usage'
import { spawn, type ChildProcess } from 'child_process'
import fs from 'node:fs'
import os from 'node:os'
import { readFile } from 'fs/promises'
import path, { join } from 'path'
import { isDeepStrictEqual } from 'node:util'
import { VELA_HOME, writeJsonFile } from '../utils/config-utils'
import { assertGlobalDataReady } from '../services/app-data-locator'
import { StringDecoder } from 'node:string_decoder'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { parse as parseToml } from 'smol-toml'
import type {
  MCPConfigLoadResult,
  MCPConnectionStatus,
  MCPResourceDescription,
  MCPServerStatus,
  MCPServerSummary,
  MCPToolDescription,
} from '../../src/shared/ipc-channels'
import {
  isValidMCPServerId,
  MCP_SERVER_ID_PATTERN,
  type EditableMCPServer,
  type ExternalMCPCandidate,
  type ExternalMCPClientSource,
  type SaveMCPServerInput,
  type MCPTransportType,
} from '../../src/shared/mcp-config'

export interface MCPServerConfig {
  id: string
  name: string
  transport: MCPTransportType
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  /** 远程服务的请求头 */
  headers?: Record<string, string>
  disabled?: boolean
}

interface ExternalConfigOptions { homeDir?: string; appDataDir?: string; platform?: NodeJS.Platform }

function externalConfigRoots(options?: ExternalConfigOptions) {
  const homeDir = options?.homeDir ?? os.homedir()
  const platform = options?.platform ?? process.platform
  const appDataDir = options?.appDataDir ?? (
    platform === 'win32'
      ? (process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'))
      : platform === 'darwin'
        ? path.join(homeDir, 'Library', 'Application Support')
        : (process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config'))
  )
  return { homeDir, appDataDir }
}

type ServerEntry = Omit<MCPServerConfig, 'id' | 'name' | 'transport'> & { type?: MCPTransportType }
export interface MCPConfig {
  mcpServers: Record<string, ServerEntry>
}

function transportFor(entry: ServerEntry): MCPTransportType {
  if (!entry.url) return 'stdio'
  if (entry.type === 'http' || entry.type === 'sse') return entry.type
  return /\/sse\/?(?:[?#]|$)/iu.test(entry.url) ? 'sse' : 'http'
}

function validPairs(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([key, v]) => typeof v === 'string' && !!key && !/[=\0\r\n]/u.test(key) && !v.includes('\0'))
}

// Finder launches apps with a minimal PATH. Never evaluate shell startup files.
export function mcpEnvironment(overrides: Record<string, string> = {}, platform = process.platform, home = os.homedir()): Record<string, string> {
  const env = { ...getDefaultEnvironment(), ...overrides }
  if (platform === 'darwin' && overrides.PATH === undefined) {
    const paths = [...(env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.local/bin'), join(home, '.volta/bin'), join(home, '.bun/bin')]
    env.PATH = [...new Set(paths.filter(Boolean))].join(':')
  }
  return env
}

export interface MCPToolDesc extends MCPToolDescription {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  serverId: string
}

export interface MCPResourceDesc extends MCPResourceDescription {
  uri: string
  name: string
  description?: string
  mimeType?: string
  serverId: string
}

interface MCPServerRuntime {
  config: MCPServerConfig
  status: MCPConnectionStatus
  process?: ChildProcess
  remote?: Client
  tools: MCPToolDesc[]
  resources: MCPResourceDesc[]
  error?: string
  buffer: string
  nextRequestId: number
  pendingRequests: Map<number, {
    resolve: (result: unknown) => void
    reject: (error: Error) => void
  }>
}

class MCPManagerImpl {
  private servers: Map<string, MCPServerRuntime> = new Map()
  private loadedConfigs: Map<string, MCPServerConfig> = new Map()

  private onStatusChange?: (serverId: string, status: MCPConnectionStatus, error?: string) => void
  private onToolsChange?: (tools: MCPToolDesc[]) => void

  setCallbacks(callbacks: {
    onStatusChange?: (serverId: string, status: MCPConnectionStatus, error?: string) => void
    onToolsChange?: (tools: MCPToolDesc[]) => void
  }) {
    this.onStatusChange = callbacks.onStatusChange
    this.onToolsChange = callbacks.onToolsChange
  }

  getDefaultConfigPath(): string {
    assertGlobalDataReady()
    return join(VELA_HOME, 'mcp_config.json')
  }

  async loadConfig(): Promise<MCPConfigLoadResult> {
    const path = this.getDefaultConfigPath()
    this.loadedConfigs.clear()
    const revoke = async (result: MCPConfigLoadResult): Promise<MCPConfigLoadResult> => {
      await this.disconnectAll()
      return result
    }
    try {
      const raw = await readFile(path, 'utf-8')
      const parsed: unknown = JSON.parse(raw)

      if (
        !parsed
        || typeof parsed !== 'object'
        || !('mcpServers' in parsed)
        || !parsed.mcpServers
        || typeof parsed.mcpServers !== 'object'
        || Array.isArray(parsed.mcpServers)
      ) {
        return revoke({ status: 'error', servers: [], error: 'MCP_CONFIG_INVALID' })
      }

      const servers: MCPServerSummary[] = []
      const trustedConfigs = new Map<string, MCPServerConfig>()
      for (const [id, value] of Object.entries(parsed.mcpServers)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          return revoke({ status: 'error', servers: [], error: 'MCP_CONFIG_INVALID' })
        }
        const cfg = value as MCPConfig['mcpServers'][string]
        if (
          (cfg.command !== undefined && typeof cfg.command !== 'string')
          || (cfg.args !== undefined && (!Array.isArray(cfg.args) || cfg.args.some(arg => typeof arg !== 'string')))
          || (cfg.env !== undefined && (
            !cfg.env
            || typeof cfg.env !== 'object'
            || Array.isArray(cfg.env)
            || Object.values(cfg.env).some(entry => typeof entry !== 'string')
          ))
          || (cfg.url !== undefined && typeof cfg.url !== 'string')
          || (cfg.headers !== undefined && (
            !cfg.headers
            || typeof cfg.headers !== 'object'
            || Array.isArray(cfg.headers)
            || Object.values(cfg.headers).some(entry => typeof entry !== 'string')
          ))
          || (cfg.disabled !== undefined && typeof cfg.disabled !== 'boolean')
          || (cfg.type !== undefined && !['stdio', 'sse', 'http'].includes(cfg.type))
        ) {
          return revoke({ status: 'error', servers: [], error: 'MCP_CONFIG_INVALID' })
        }
        const hasCommand = typeof cfg.command === 'string' && cfg.command.trim().length > 0
        const hasUrl = typeof cfg.url === 'string' && cfg.url.trim().length > 0
        if (hasCommand === hasUrl) {
          return revoke({ status: 'error', servers: [], error: 'MCP_CONFIG_INVALID' })
        }
        const trustedConfig: MCPServerConfig = {
          id,
          name: id,
          transport: transportFor(cfg),
          command: cfg.command,
          args: cfg.args,
          env: cfg.env,
          url: cfg.url,
          ...(cfg.headers ? { headers: cfg.headers } : {}),
          ...(cfg.disabled !== undefined ? { disabled: cfg.disabled } : {}),
        }
        trustedConfigs.set(id, trustedConfig)
        if (!cfg.disabled) {
          servers.push({ id, name: id, transport: trustedConfig.transport })
        }
      }
      for (const [id, runtime] of this.servers) {
        const trustedConfig = trustedConfigs.get(id)
        if (!trustedConfig || !isDeepStrictEqual(runtime.config, trustedConfig)) {
          await this.disconnect(id)
        }
      }
      this.loadedConfigs = trustedConfigs
      return { status: 'loaded', servers }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return revoke({ status: 'missing', servers: [] })
      }
      return revoke({ status: 'error', servers: [], error: 'MCP_CONFIG_INVALID' })
    }
  }

  async connect(serverId: string): Promise<void> {
    const config = this.loadedConfigs.get(serverId)
    if (!config || config.disabled) throw new Error('MCP_SERVER_NOT_CONFIGURED')
    if (this.servers.has(config.id)) {
      await this.disconnect(config.id)
    }

    const runtime: MCPServerRuntime = {
      config,
      status: 'connecting',
      tools: [],
      resources: [],
      buffer: '',
      nextRequestId: 1,
      pendingRequests: new Map(),
    }
    this.servers.set(config.id, runtime)
    this.notifyStatusChange(config.id, 'connecting')

    try {
      if (config.transport === 'stdio') {
        await this.connectStdio(runtime)
        await this.initializeSession(runtime)
        await this.discoverTools(runtime)
        await this.discoverResources(runtime)
      } else {
        const { connectRemote } = await import('./remote-client')
        if (this.servers.get(serverId) !== runtime) throw new Error('MCP_SERVER_NOT_CONFIGURED')
        await connectRemote(config, client => {
          runtime.remote = client
          client.onclose = () => this.closed(runtime)
        }, runtime.tools, runtime.resources)
      }
      if (runtime.status !== 'connecting' || this.servers.get(serverId) !== runtime) throw new Error('MCP_CONNECT_FAILED')
      runtime.status = 'connected'
      this.notifyStatusChange(config.id, 'connected')
      this.notifyToolsChange()
    } catch {
      runtime.process?.kill()
      void runtime.remote?.close().catch(() => undefined)
      runtime.pendingRequests.forEach(p => p.reject(new Error('MCP_CONNECT_FAILED')))
      runtime.pendingRequests.clear()
      runtime.status = 'error'
      runtime.error = 'MCP_CONNECT_FAILED'
      if (this.servers.get(serverId) === runtime) this.notifyStatusChange(config.id, 'error', runtime.error)
      throw new Error(runtime.error)
    }
  }

  private async connectStdio(runtime: MCPServerRuntime): Promise<void> {
    const { command, args = [], env } = runtime.config
    if (!command) {
      throw new Error('MCP_STDIO_COMMAND_REQUIRED')
    }

    const proc = spawn(command, args, {
      // Our main-process ProcessEnv declaration requires Vite paths. Child processes do not need them.
      env: mcpEnvironment(env) as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    runtime.process = proc
    const decoder = new StringDecoder('utf8')
    proc.stdout?.on('data', (data: Buffer) => {
      runtime.buffer += decoder.write(data)
      this.processBuffer(runtime)
    })
    // Drain diagnostic output without printing credentials or manuscript text.
    proc.stderr?.resume?.()
    proc.on('exit', () => this.closed(runtime))
    proc.on('error', () => this.closed(runtime))
    proc.stdin?.on?.('error', () => this.closed(runtime))
  }

  private closed(runtime: MCPServerRuntime): void {
    runtime.pendingRequests.forEach(p => p.reject(new Error('MCP_CONNECT_FAILED')))
    runtime.pendingRequests.clear()
    if (this.servers.get(runtime.config.id) !== runtime || runtime.status === 'error') return
    runtime.status = 'disconnected'
    runtime.tools = []
    runtime.resources = []
    this.notifyStatusChange(runtime.config.id, 'disconnected')
    this.notifyToolsChange()
  }

  private processBuffer(runtime: MCPServerRuntime): void {
    const lines = runtime.buffer.split('\n')
    runtime.buffer = lines.pop() ?? ''

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue

      const msg = parseJsonOrUndefined(trimmed, `MCP server ${runtime.config.id} wrote a non-JSON stdout line`)
      if (msg && typeof msg === 'object') this.handleMessage(runtime, msg as Record<string, unknown>)
    }
  }

  private handleMessage(runtime: MCPServerRuntime, msg: Record<string, unknown>): void {
    if ('id' in msg && msg.id != null) {
      const pending = runtime.pendingRequests.get(msg.id as number)
      if (pending) {
        runtime.pendingRequests.delete(msg.id as number)
        if ('error' in msg) {
          const err = msg.error as { message?: unknown }
          pending.reject(new Error(typeof err?.message === 'string' ? err.message : 'MCP error'))
        } else {
          pending.resolve(msg.result)
        }
      }
    }
  }

  private sendRequest(runtime: MCPServerRuntime, method: string, params?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = runtime.nextRequestId++
      if (runtime.status !== 'connecting' && runtime.status !== 'connected') return reject(new Error('MCP_CONNECT_FAILED'))
      const timer = setTimeout(() => {
        runtime.pendingRequests.delete(id)
        reject(new Error('MCP_REQUEST_TIMEOUT'))
      }, 10_000)
      runtime.pendingRequests.set(id, {
        resolve: result => { clearTimeout(timer); resolve(result) },
        reject: error => { clearTimeout(timer); reject(error) },
      })

      const msg = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: params ?? {},
      })

      runtime.process?.stdin?.write(msg + '\n')

    })
  }

  private async initializeSession(runtime: MCPServerRuntime): Promise<void> {
    await this.sendRequest(runtime, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: {
        name: 'pagekin',
        version: '1.0.0',
      },
    })

    const msg = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    })
    runtime.process?.stdin?.write(msg + '\n')
  }

  private async discoverTools(runtime: MCPServerRuntime): Promise<void> {
    try {
      const result = await this.sendRequest(runtime, 'tools/list') as { tools?: MCPToolDesc[] }
      runtime.tools = (result?.tools ?? []).map(t => ({
        ...t,
        serverId: runtime.config.id,
      }))
    } catch {
      runtime.tools = []
    }
  }

  private async discoverResources(runtime: MCPServerRuntime): Promise<void> {
    try {
      const result = await this.sendRequest(runtime, 'resources/list') as { resources?: MCPResourceDesc[] }
      runtime.resources = (result?.resources ?? []).map(r => ({
        ...r,
        serverId: runtime.config.id,
      }))
    } catch {
      runtime.resources = []
    }
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<{
    success: boolean
    content: string
    error?: string
  }> {
    const runtime = this.servers.get(serverId)
    const knownTool = runtime?.tools.some(tool => tool.name === toolName) && /^[a-zA-Z0-9_.-]{1,100}$/.test(toolName)
    const finish = startProtocolCall('mcp-client', knownTool ? toolName : 'tools/call')
    let ok = false
    try {
      if (!runtime || runtime.status !== 'connected') return { success: false, content: '', error: 'MCP_SERVER_NOT_CONNECTED' }
      const result = (runtime.remote
        ? await runtime.remote.callTool({ name: toolName, arguments: args })
        : await this.sendRequest(runtime, 'tools/call', {
          name: toolName,
          arguments: args,
        })) as { isError?: boolean; content?: Array<{ type: string; text?: string }> }

      const textParts = (result?.content ?? [])
        .filter(c => c.type === 'text')
        .map(c => c.text ?? '')
        .join('\n')

      if (result?.isError) return { success: false, content: textParts, error: 'IPC_HANDLER_FAILED' }
      ok = true
      return { success: true, content: textParts }
    } catch {
      return { success: false, content: '', error: 'MCP_CONNECT_FAILED' }
    } finally {
      finish(ok ? 'success' : 'failure')
    }
  }

  async disconnect(serverId: string): Promise<void> {
    const runtime = this.servers.get(serverId)
    if (!runtime) return

    this.servers.delete(serverId)
    runtime.process?.kill()
    if (runtime.remote) await runtime.remote.close().catch(() => undefined)
    runtime.pendingRequests.forEach(p => p.reject(new Error('MCP_SERVER_NOT_CONNECTED')))
    runtime.pendingRequests.clear()
    this.notifyStatusChange(serverId, 'disconnected')
    this.notifyToolsChange()
  }

  async disconnectAll(): Promise<void> {
    await Promise.all([...this.servers.keys()].map(id => this.disconnect(id)))
  }

  getAllTools(): MCPToolDesc[] {
    const tools: MCPToolDesc[] = []
    for (const runtime of this.servers.values()) {
      if (runtime.status === 'connected') {
        tools.push(...runtime.tools)
      }
    }
    return tools
  }

  getAllResources(): MCPResourceDesc[] {
    const resources: MCPResourceDesc[] = []
    for (const runtime of this.servers.values()) {
      if (runtime.status === 'connected') {
        resources.push(...runtime.resources)
      }
    }
    return resources
  }

  getServersStatus(): MCPServerStatus[] {
    return Array.from(this.servers.values()).map(r => ({
      id: r.config.id,
      name: r.config.name,
      status: r.status,
      toolCount: r.tools.length,
      error: r.error,
    }))
  }

  /** 读取原始配置字典（文件缺失时返回空对象）。 */
  private readRawConfigMap(): Record<string, MCPConfig['mcpServers'][string]> {
    const configPath = this.getDefaultConfigPath()
    if (!fs.existsSync(configPath)) return {}
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || !('mcpServers' in parsed)) {
      throw new Error('MCP_CONFIG_INVALID')
    }
    const map = (parsed as { mcpServers?: unknown }).mcpServers
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      throw new Error('MCP_CONFIG_INVALID')
    }
    return { ...(map as Record<string, MCPConfig['mcpServers'][string]>) }
  }

  /** Never return command arguments, complete remote URLs or credential values to the renderer. */
  async getEditableServers(): Promise<{
    success: boolean
    servers: EditableMCPServer[]
    configPath: string
    error?: string
  }> {
    const configPath = this.getDefaultConfigPath()
    const loadResult = await this.loadConfig()
    if (loadResult.status === 'error') {
      return { success: false, servers: [], configPath, error: loadResult.error }
    }
    const servers: EditableMCPServer[] = []
    for (const cfg of this.loadedConfigs.values()) {
      const runtime = this.servers.get(cfg.id)
      servers.push({
        id: cfg.id,
        transport: cfg.transport,
        ...(cfg.command !== undefined ? { command: cfg.command } : {}),
        argsCount: cfg.args?.length ?? 0,
        envKeys: cfg.env ? Object.keys(cfg.env) : [],
        ...(cfg.url ? { urlOrigin: URL.parse(cfg.url)?.origin ?? '' } : {}),
        ...(cfg.headers ? { headersKeys: Object.keys(cfg.headers) } : {}),
        disabled: Boolean(cfg.disabled),
        status: runtime?.status ?? 'disconnected',
        toolCount: runtime?.tools.length ?? 0,
        ...(runtime?.error ? { error: runtime.error } : {}),
      })
    }
    return { success: true, servers, configPath }
  }

  /** 新增或更新外部 MCP 服务器配置，并立即刷新受信任配置。 */
  async saveServer(input: SaveMCPServerInput): Promise<MCPConfigLoadResult> {
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    if (!isValidMCPServerId(id)) {
      throw new Error('MCP_CONFIG_INVALID')
    }
    const existingMap = this.readRawConfigMap()
    const originalId = input.originalId?.trim()
    if (originalId && !Object.hasOwn(existingMap, originalId)) throw new Error('MCP_SERVER_NOT_CONFIGURED')
    if (id !== originalId && Object.hasOwn(existingMap, id)) throw new Error('MCP_CONFIG_INVALID')
    const previousEntry = originalId ? existingMap[originalId] : undefined

    const entry: MCPConfig['mcpServers'][string] = {}
    if (input.transport === 'sse' || input.transport === 'http') {
      const url = input.keepExistingUrl && !input.url ? previousEntry?.url ?? ''
        : typeof input.url === 'string' ? input.url.trim() : ''
      const parsed = URL.parse(url)
      if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
        || (input.keepExistingHeaders && previousEntry?.url !== url)) throw new Error('MCP_CONFIG_INVALID')
      entry.type = input.transport
      entry.url = url
      const headers = input.keepExistingHeaders && !input.headers
        ? previousEntry?.headers
        : input.headers
      if (headers && (!validPairs(headers) || Object.values(headers).some(v => /[\r\n]/u.test(v)))) throw new Error('MCP_CONFIG_INVALID')
      if (headers && Object.keys(headers).length > 0) {
        entry.headers = { ...headers }
      }
    } else {
      const command = typeof input.command === 'string' ? input.command.trim() : ''
      if (input.transport !== 'stdio' || !command || command.includes('\0')) {
        throw new Error('MCP_CONFIG_INVALID')
      }
      entry.command = command
      if (input.keepExistingArgs && (!previousEntry || command !== previousEntry.command || input.args)) throw new Error('MCP_CONFIG_INVALID')
      const args = (input.keepExistingArgs ? previousEntry?.args : input.args) ?? []
      if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('MCP_CONFIG_INVALID')
      if (args.length > 0) entry.args = args
      if (input.keepExistingEnv && (command !== previousEntry?.command || !isDeepStrictEqual(args, previousEntry?.args ?? []))) throw new Error('MCP_CONFIG_INVALID')
      const env = input.keepExistingEnv && !input.env
        ? previousEntry?.env
        : input.env
      if (env && !validPairs(env)) throw new Error('MCP_CONFIG_INVALID')
      if (env && Object.keys(env).length > 0) {
        entry.env = { ...env }
      }
    }

    if (input.disabled) entry.disabled = true

    if (originalId && originalId !== id) {
      delete existingMap[originalId]
    }
    existingMap[id] = entry

    writeJsonFile(this.getDefaultConfigPath(), { mcpServers: existingMap })
    return await this.loadConfig()
  }

  /** 删除外部 MCP 服务器并断开连接。 */
  async deleteServer(serverId: string): Promise<MCPConfigLoadResult> {
    const existingMap = this.readRawConfigMap()
    if (Object.hasOwn(existingMap, serverId)) {
      delete existingMap[serverId]
      writeJsonFile(this.getDefaultConfigPath(), { mcpServers: existingMap })
    }
    await this.disconnect(serverId)
    return await this.loadConfig()
  }

  /** 从本机 Claude Desktop / Claude Code / Antigravity / Codex 配置文件发现可导入的 MCP 项（只读扫描）。 */
  discoverExternalConfigs(options?: ExternalConfigOptions): ExternalMCPCandidate[] {
    const { homeDir, appDataDir } = externalConfigRoots(options)
    const sources = this.readExternalSourceEntries(homeDir, appDataDir)
    const configuredIds = new Set(this.loadedConfigs.keys())
    const seen = new Set<string>()
    const candidates: ExternalMCPCandidate[] = []

    for (const item of sources) {
      const dedupeKey = `${item.source}:${item.id}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      const transport = transportFor(item.entry)
      const summary = item.entry.url ? URL.parse(item.entry.url)?.origin ?? '' : item.entry.command ?? ''
      candidates.push({
        source: item.source,
        sourceLabel: item.sourceLabel,
        configPath: item.configPath,
        id: item.id,
        transport,
        summary,
        alreadyConfigured: configuredIds.has(item.id),
      })
    }
    return candidates
  }

  /** 将某个外部客户端（Claude / Antigravity / Codex）的 MCP 条目导入到 Pagekin 的 mcp_config.json。 */
  async importExternalServer(
    source: ExternalMCPClientSource,
    serverId: string,
    options?: ExternalConfigOptions,
  ): Promise<{ success: boolean; importedId?: string; error?: string }> {
    const { homeDir, appDataDir } = externalConfigRoots(options)
    const entries = this.readExternalSourceEntries(homeDir, appDataDir)
    const matched = entries.find(item => item.source === source && item.id === serverId)
    if (!matched) {
      return { success: false, error: 'MCP_SERVER_NOT_CONFIGURED' }
    }
    const safeId = MCP_SERVER_ID_PATTERN.test(matched.id.trim())
      ? matched.id.trim()
      : matched.id.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^[^A-Za-z0-9]+/u, '') || 'imported-mcp'

    await this.saveServer({
      id: safeId,
      disabled: matched.entry.disabled,
      transport: transportFor(matched.entry),
      command: matched.entry.command,
      args: matched.entry.args,
      env: matched.entry.env,
      url: matched.entry.url,
      headers: matched.entry.headers,
    })
    return { success: true, importedId: safeId }
  }

  private readExternalSourceEntries(
    homeDir: string,
    appDataDir: string,
  ): Array<{
    source: ExternalMCPClientSource
    sourceLabel: readonly [string, string]
    configPath: string
    id: string
    entry: MCPConfig['mcpServers'][string]
  }> {
    const results: Array<{
      source: ExternalMCPClientSource
      sourceLabel: readonly [string, string]
      configPath: string
      id: string
      entry: MCPConfig['mcpServers'][string]
    }> = []

    const jsonFiles: Array<{ source: ExternalMCPClientSource; label: readonly [string, string]; filePath: string }> = [
      { source: 'antigravity', label: ['Antigravity', 'Antigravity'], filePath: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json') },
      { source: 'claude', label: ['Claude', 'Claude'], filePath: path.join(homeDir, '.claude.json') },
      {
        source: 'claude',
        label: ['Claude Desktop', 'Claude Desktop'],
        filePath: path.join(appDataDir, 'Claude', 'claude_desktop_config.json'),
      },
    ]

    for (const spec of jsonFiles) {
      if (!fs.existsSync(spec.filePath)) continue
      try {
        const parsed = JSON.parse(fs.readFileSync(spec.filePath, 'utf8')) as { mcpServers?: unknown }
        if (!parsed?.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers)) continue
        for (const [id, rawValue] of Object.entries(parsed.mcpServers as Record<string, unknown>)) {
          if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) continue
          const candidate = rawValue as Record<string, unknown>
          const command = typeof candidate.command === 'string' && candidate.command.trim() ? candidate.command.trim() : undefined
          const url = typeof candidate.url === 'string' && candidate.url.trim()
            ? candidate.url.trim()
            : typeof candidate.serverUrl === 'string' && candidate.serverUrl.trim()
              ? candidate.serverUrl.trim()
              : undefined
          if (!command && !url) continue
          if (candidate.args !== undefined && (!Array.isArray(candidate.args) || !candidate.args.every(v => typeof v === 'string'))) continue
          const args = candidate.args as string[] | undefined
          const env = validPairs(candidate.env) ? candidate.env : undefined
          const headers = validPairs(candidate.headers) ? candidate.headers : undefined
          const type = candidate.type === 'sse' || candidate.type === 'http' ? candidate.type : undefined
          const disabled = candidate.disabled === true
          results.push({
            source: spec.source,
            sourceLabel: spec.label,
            configPath: spec.filePath,
            id,
            entry: command
              ? { command, disabled, ...(args?.length ? { args } : {}), ...(env && Object.keys(env).length ? { env } : {}) }
              : { url, type, disabled, ...(headers && Object.keys(headers).length ? { headers } : {}) },
          })
        }
      } catch {
        // 跳过无法解析的外部配置文件。
      }
    }

    // 读取 Codex ~/.codex/config.toml 中的 [mcp_servers.<id>] 与 [mcp_servers.<id>.env]
    const codexToml = path.join(homeDir, '.codex', 'config.toml')
    if (fs.existsSync(codexToml)) {
      try {
        const parsedCodex = parseCodexMcpToml(fs.readFileSync(codexToml, 'utf8'))
        for (const [id, entry] of Object.entries(parsedCodex)) {
          results.push({
            source: 'codex',
            sourceLabel: ['Codex', 'Codex'],
            configPath: codexToml,
            id,
            entry,
          })
        }
      } catch {
        // 跳过无法解析的 Codex 配置。
      }
    }

    return results
  }

  private notifyStatusChange(serverId: string, status: MCPConnectionStatus, error?: string) {
    this.onStatusChange?.(serverId, status, error)
  }

  private notifyToolsChange() {
    this.onToolsChange?.(this.getAllTools())
  }
}

export const mcpManager = new MCPManagerImpl()

export function parseCodexMcpToml(toml: string): Record<string, ServerEntry> {
  const servers: Record<string, ServerEntry> = Object.create(null)
  const entries = parseToml(toml).mcp_servers
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return servers
  for (const [id, raw] of Object.entries(entries)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    const disabled = item.enabled === false
    if (typeof item.command === 'string' && item.command.trim()) {
      if (item.args !== undefined && (!Array.isArray(item.args) || !item.args.every(arg => typeof arg === 'string'))) continue
      const env = validPairs(item.env) ? item.env : undefined
      servers[id] = { command: item.command, args: item.args as string[] | undefined, env, disabled }
    } else if (typeof item.url === 'string' && item.url.trim()) {
      servers[id] = { url: item.url, type: 'http', headers: validPairs(item.http_headers) ? item.http_headers : undefined, disabled }
    }
  }
  return servers
}
