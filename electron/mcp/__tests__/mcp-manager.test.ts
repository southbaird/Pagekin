import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { format } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('child_process', () => ({ spawn: spawnMock }))
vi.mock('electron', () => ({ app: { getPath: vi.fn(() => 'C:/REAL-HOME-MUST-NOT-BE-READ') } }))

type Manager = typeof import('../mcp-manager')['mcpManager']

let fixtureRoot = ''
let velaHome = ''
let mcpManager: Manager

function createMcpProcess(options: { initializeError?: unknown; failToStart?: boolean; neverRespond?: boolean; toolName?: string; failToolCall?: boolean } = {}) {
  const processEmitter = new EventEmitter()
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  const stdin = {
    write: vi.fn((raw: string) => {
      const request = JSON.parse(raw) as { id?: number; method: string }
      if (request.id === undefined) return true
      if (options.failToStart) {
        queueMicrotask(() => processEmitter.emit('error', new Error('SECRET_CHILD_ERROR_MARKER')))
        return true
      }
      if (options.neverRespond) return true

      const payload = request.method === 'initialize' && options.initializeError
        ? { error: { message: options.initializeError } }
        : {
            result: request.method === 'tools/list'
              ? { tools: options.toolName ? [{ name: options.toolName }] : [] }
              : request.method === 'resources/list'
                ? { resources: [] }
                : request.method === 'tools/call' ? { isError: options.failToolCall, content: [] } : {},
          }
      queueMicrotask(() => {
        stdout.emit('data', Buffer.from(`${JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          ...payload,
        })}\n`))
      })
      return true
    }),
  }

  return Object.assign(processEmitter, {
    stdout,
    stderr,
    stdin,
    kill: vi.fn(),
  })
}

function writeConfig(value: unknown): void {
  fs.writeFileSync(
    path.join(velaHome, 'mcp_config.json'),
    typeof value === 'string' ? value : JSON.stringify(value),
    'utf8',
  )
}

beforeEach(async () => {
  vi.resetModules()
  spawnMock.mockReset()
  velaHome = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'ai-novel-mcp-'))
  fixtureRoot = velaHome
    velaHome = await (await import('../../services/__tests__/global-data-fixture')).prepareGlobalDataFixture(fixtureRoot)
  mcpManager = (await import('../mcp-manager')).mcpManager
})

afterEach(async () => {
  vi.useRealTimers()
  await mcpManager.disconnectAll()
  delete process.env.AI_NOVEL_VELA_HOME
    delete process.env.AI_NOVEL_APP_DATA_HOME
  fs.rmSync(fixtureRoot, { recursive: true, force: true })
})

describe('MCP trusted configuration boundary', () => {
  it('uses the isolated VELA_HOME and distinguishes a missing config', async () => {
    expect(mcpManager.getDefaultConfigPath()).toBe(path.join(velaHome, 'mcp_config.json'))
    await expect(mcpManager.loadConfig()).resolves.toEqual({ status: 'missing', servers: [] })
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('revokes previously trusted ids when a reload is missing or corrupt', async () => {
    writeConfig({ mcpServers: { old_server: { command: 'node' } } })
    await expect(mcpManager.loadConfig()).resolves.toMatchObject({ status: 'loaded' })
    fs.unlinkSync(path.join(velaHome, 'mcp_config.json'))

    await expect(mcpManager.loadConfig()).resolves.toEqual({ status: 'missing', servers: [] })
    await expect(mcpManager.connect('old_server')).rejects.toThrow('MCP_SERVER_NOT_CONFIGURED')

    writeConfig({ mcpServers: { old_server: { command: 'node' } } })
    await expect(mcpManager.loadConfig()).resolves.toMatchObject({ status: 'loaded' })
    writeConfig('{BROKEN_MCP_CONFIG')

    await expect(mcpManager.loadConfig()).resolves.toMatchObject({ status: 'error', servers: [] })
    await expect(mcpManager.connect('old_server')).rejects.toThrow('MCP_SERVER_NOT_CONFIGURED')
  })

  it('disconnects an active server when its configuration becomes missing', async () => {
    writeConfig({ mcpServers: { old_server: { command: 'node' } } })
    const process = createMcpProcess()
    spawnMock.mockReturnValue(process)
    await mcpManager.loadConfig()
    await mcpManager.connect('old_server')
    fs.unlinkSync(path.join(velaHome, 'mcp_config.json'))

    await expect(mcpManager.loadConfig()).resolves.toEqual({ status: 'missing', servers: [] })

    expect(process.kill).toHaveBeenCalledOnce()
    expect(mcpManager.getServersStatus()).toEqual([])
  })

  it('disconnects an active server when its configuration becomes corrupt', async () => {
    writeConfig({ mcpServers: { old_server: { command: 'node' } } })
    const process = createMcpProcess()
    spawnMock.mockReturnValue(process)
    await mcpManager.loadConfig()
    await mcpManager.connect('old_server')
    writeConfig('{BROKEN_MCP_CONFIG')

    await expect(mcpManager.loadConfig()).resolves.toMatchObject({ status: 'error', servers: [] })

    expect(process.kill).toHaveBeenCalledOnce()
    expect(mcpManager.getServersStatus()).toEqual([])
  })

  it('keeps unchanged connections and disconnects deleted or changed servers on reload', async () => {
    writeConfig({
      mcpServers: {
        unchanged: { command: 'node', args: ['same.js'] },
        changed: { command: 'node', args: ['old.js'] },
        deleted: { command: 'node', args: ['gone.js'] },
      },
    })
    const unchangedProcess = createMcpProcess()
    const changedProcess = createMcpProcess()
    const deletedProcess = createMcpProcess()
    spawnMock
      .mockReturnValueOnce(unchangedProcess)
      .mockReturnValueOnce(changedProcess)
      .mockReturnValueOnce(deletedProcess)
    await mcpManager.loadConfig()
    await mcpManager.connect('unchanged')
    await mcpManager.connect('changed')
    await mcpManager.connect('deleted')

    writeConfig({
      mcpServers: {
        unchanged: { command: 'node', args: ['same.js'] },
        changed: { command: 'node', args: ['new.js'] },
        added: { command: 'node', args: ['new-server.js'] },
      },
    })
    await mcpManager.loadConfig()

    expect(unchangedProcess.kill).not.toHaveBeenCalled()
    expect(changedProcess.kill).toHaveBeenCalledOnce()
    expect(deletedProcess.kill).toHaveBeenCalledOnce()
    expect(mcpManager.getServersStatus().map(server => server.id)).toEqual(['unchanged'])
  })

  it('reports a malformed config instead of treating it as missing', async () => {
    writeConfig({
      mcpServers: {
        appears_before_damage: { command: 'node' },
        damaged: { args: 'not-an-array' },
      },
    })
    await expect(mcpManager.loadConfig()).resolves.toEqual({
      status: 'error',
      servers: [],
      error: 'MCP_CONFIG_INVALID',
    })
    await expect(mcpManager.connect('appears_before_damage')).rejects.toThrow('MCP_SERVER_NOT_CONFIGURED')
  })

  it('reports invalid JSON as corrupt configuration', async () => {
    writeConfig('{BROKEN_MCP_CONFIG')
    await expect(mcpManager.loadConfig()).resolves.toEqual({
      status: 'error',
      servers: [],
      error: 'MCP_CONFIG_INVALID',
    })
  })

  it.each([
    { serverConfig: {}, caseName: 'neither transport' },
    { serverConfig: { command: 'node', url: 'https://example.invalid/sse' }, caseName: 'ambiguous transport' },
    { serverConfig: { command: '   ' }, caseName: 'blank command' },
    { serverConfig: { url: '   ' }, caseName: 'blank URL' },
  ])('rejects $caseName instead of loading an unusable server', async ({ serverConfig }) => {
    writeConfig({ mcpServers: { invalid: serverConfig } })
    await expect(mcpManager.loadConfig()).resolves.toMatchObject({ status: 'error', servers: [] })
    await expect(mcpManager.connect('invalid')).rejects.toThrow('MCP_SERVER_NOT_CONFIGURED')
  })

  it('keeps command arguments, environment, and credential URLs in the main process', async () => {
    writeConfig({
      mcpServers: {
        secret_stdio_server: {
          command: 'SECRET_COMMAND_MARKER',
          args: ['SECRET_ARGUMENT_MARKER'],
          env: { API_KEY: 'SECRET_ENV_MARKER' },
        },
        secret_sse_server: {
          url: 'https://user:SECRET_URL_MARKER@example.invalid/sse',
        },
      },
    })

    const result = await mcpManager.loadConfig()

    expect(result).toEqual({
      status: 'loaded',
      servers: [
        { id: 'secret_stdio_server', name: 'secret_stdio_server', transport: 'stdio' },
        { id: 'secret_sse_server', name: 'secret_sse_server', transport: 'sse' },
      ],
    })
    expect(JSON.stringify(result)).not.toMatch(/SECRET_(?:COMMAND|ARGUMENT|ENV|URL)_MARKER/u)
  })

  it('preserves private URLs and headers when editing without sending either to the renderer', async () => {
    const url = 'https://example.invalid/secret-path?key=secret-token'
    const headers = { Authorization: 'secret-header' }
    await mcpManager.saveServer({ id: 'remote', transport: 'http', url, headers })
    const editable = await mcpManager.getEditableServers()
    expect(JSON.stringify(editable)).not.toContain('secret-')
    expect(editable.servers[0]).toMatchObject({ urlOrigin: 'https://example.invalid', headersKeys: ['Authorization'] })
    await mcpManager.saveServer({ id: 'remote', originalId: 'remote', transport: 'http', disabled: true, keepExistingUrl: true, keepExistingHeaders: true })
    expect(JSON.parse(fs.readFileSync(mcpManager.getDefaultConfigPath(), 'utf8')).mcpServers.remote).toMatchObject({ url, headers, disabled: true })
    await expect(mcpManager.saveServer({
      id: 'remote', originalId: 'remote', transport: 'http', url: 'https://other.invalid', keepExistingHeaders: true,
    })).rejects.toThrow('MCP_CONFIG_INVALID')
  })

  it('rejects an id that was not loaded from the trusted config', async () => {
    await expect(mcpManager.connect('unconfigured')).rejects.toThrow('MCP_SERVER_NOT_CONFIGURED')
    expect(spawnMock).not.toHaveBeenCalled()
  })

  it('hides the child window and connects only a loaded stdio server', async () => {
    writeConfig({
      mcpServers: {
        hidden_window_test: {
          command: 'node',
          args: ['server.js'],
          env: { MCP_TEST: '1' },
        },
      },
    })
    spawnMock.mockReturnValue(createMcpProcess())
    await mcpManager.loadConfig()

    await mcpManager.connect('hidden_window_test')

    expect(spawnMock).toHaveBeenCalledWith('node', ['server.js'], {
      env: expect.objectContaining({ MCP_TEST: '1' }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  })

  it('logs a non-JSON stdout line without echoing its content', async () => {
    writeConfig({ mcpServers: { noisy: { command: 'node' } } })
    const child = createMcpProcess()
    spawnMock.mockReturnValue(child)
    await mcpManager.loadConfig()
    await mcpManager.connect('noisy')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    child.stdout.emit('data', Buffer.from('sk-live-SECRET_STDOUT_MARKER\n"sk-live-SECRET_JSON_STRING"\n'))

    expect(warn).toHaveBeenCalledOnce()
    expect(format(...warn.mock.calls[0])).not.toContain('sk-live')
  })

  it('rejects when MCP session initialization fails and preserves an error status', async () => {
    writeConfig({ mcpServers: { broken: { command: 'node' } } })
    spawnMock.mockReturnValue(createMcpProcess({ initializeError: 'SECRET_INITIALIZE_ERROR_MARKER' }))
    await mcpManager.loadConfig()

    await expect(mcpManager.connect('broken')).rejects.toThrow('MCP_CONNECT_FAILED')
    expect(mcpManager.getServersStatus()).toEqual([
      expect.objectContaining({ id: 'broken', status: 'error', error: 'MCP_CONNECT_FAILED' }),
    ])
    expect(JSON.stringify(mcpManager.getServersStatus())).not.toContain('SECRET_INITIALIZE_ERROR_MARKER')
  })

  it('rejects an error response whose message cannot become text without throwing from the stdout handler', async () => {
    writeConfig({ mcpServers: { odd: { command: 'node' } } })
    spawnMock.mockReturnValue(createMcpProcess({ initializeError: { toString: null } }))
    await mcpManager.loadConfig()

    await expect(mcpManager.connect('odd')).rejects.toThrow('MCP_CONNECT_FAILED')
  })

  it('settles once with a safe error when the child process fails to start', async () => {
    writeConfig({ mcpServers: { broken: { command: 'node' } } })
    spawnMock.mockReturnValue(createMcpProcess({ failToStart: true }))
    await mcpManager.loadConfig()

    await expect(mcpManager.connect('broken')).rejects.toThrow('MCP_CONNECT_FAILED')
    expect(mcpManager.getServersStatus()).toEqual([
      expect.objectContaining({ id: 'broken', status: 'error', error: 'MCP_CONNECT_FAILED' }),
    ])
    expect(JSON.stringify(mcpManager.getServersStatus())).not.toContain('SECRET_CHILD_ERROR_MARKER')
  })

  it('reports a stable code when a tool is called on a server that is not connected', async () => {
    await expect(mcpManager.callTool('absent', 'search', {})).resolves.toEqual({
      success: false,
      content: '',
      error: 'MCP_SERVER_NOT_CONNECTED',
    })
  })

  it('counts outbound calls including MCP tool errors and excludes connection handshakes', async () => {
    const { readProtocolUsage } = await import('../../services/protocol-usage')
    const options = { toolName: 'search', failToolCall: false }
    writeConfig({ mcpServers: { fixture: { command: 'node' } } })
    spawnMock.mockReturnValue(createMcpProcess(options))
    await mcpManager.loadConfig()
    await mcpManager.connect('fixture')
    expect(readProtocolUsage(velaHome, { period: 'all' }).entries).toHaveLength(0)
    const args = { text: 'PRIVATE_FIXTURE_TEXT' }
    expect((await mcpManager.callTool('fixture', 'search', args)).success).toBe(true)
    options.failToolCall = true
    expect((await mcpManager.callTool('fixture', 'search', args)).success).toBe(false)
    const report = readProtocolUsage(velaHome, { period: 'all' })
    expect(report.entries.map(({ source, operation, outcome }) => [source, operation, outcome])).toEqual([
      ['mcp-client', 'search', 'failure'], ['mcp-client', 'search', 'success'],
    ])
    expect(JSON.stringify(report)).not.toContain(args.text)
  })

  it('times out initialization without leaving the connection pending', async () => {
    vi.useFakeTimers()
    writeConfig({ mcpServers: { silent: { command: 'node' } } })
    spawnMock.mockReturnValue(createMcpProcess({ neverRespond: true }))
    await mcpManager.loadConfig()

    const rejection = expect(mcpManager.connect('silent')).rejects.toThrow('MCP_CONNECT_FAILED')
    await vi.advanceTimersByTimeAsync(10_000)
    await rejection
    expect(mcpManager.getServersStatus()).toEqual([
      expect.objectContaining({ id: 'silent', status: 'error' }),
    ])
  })

  it('saves, edits, deletes servers, and imports external Codex/Antigravity configs', async () => {
    await mcpManager.saveServer({
      id: 'memory',
      transport: 'stdio',
      command: 'node',
      args: ['memory.js'],
      env: { SECRET_KEY: 'top-secret' },
    })

    const editable = await mcpManager.getEditableServers()
    expect(editable.success).toBe(true)
    expect(editable.servers).toEqual([
      expect.objectContaining({
        id: 'memory',
        transport: 'stdio',
        command: 'node',
        argsCount: 1,
        envKeys: ['SECRET_KEY'],
        disabled: false,
      }),
    ])
    expect(JSON.stringify(editable)).not.toMatch(/top-secret|memory\.js/u)
    await expect(mcpManager.saveServer({
      id: 'memory', originalId: 'memory', transport: 'stdio', command: 'other', keepExistingArgs: true,
    })).rejects.toThrow('MCP_CONFIG_INVALID')

    await mcpManager.saveServer({ originalId: 'memory', id: 'memory', transport: 'stdio', command: 'node', keepExistingArgs: true, keepExistingEnv: true, disabled: true })
    await expect(mcpManager.connect('memory')).rejects.toThrow('MCP_SERVER_NOT_CONFIGURED')
    expect(JSON.parse(fs.readFileSync(mcpManager.getDefaultConfigPath(), 'utf8')).mcpServers.memory.env.SECRET_KEY).toBe('top-secret')

    const fakeHome = path.join(fixtureRoot, 'fake-home')
    fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true })
    fs.writeFileSync(path.join(fakeHome, '.codex', 'config.toml'), [
      '[mcp_servers.docs]',
      'command = "npx"',
      'args = ["-y", "@example/docs-mcp"]',
      '',
      '[mcp_servers.docs.env]',
      'DOCS_TOKEN = "abc"',
    ].join('\n'), 'utf8')

    const discovered = mcpManager.discoverExternalConfigs({ homeDir: fakeHome, appDataDir: fakeHome, platform: 'linux' })
    expect(discovered).toEqual([
      expect.objectContaining({ source: 'codex', id: 'docs', transport: 'stdio', alreadyConfigured: false }),
    ])

    const imported = await mcpManager.importExternalServer('codex', 'docs', { homeDir: fakeHome, appDataDir: fakeHome, platform: 'linux' })
    expect(imported).toEqual({ success: true, importedId: 'docs' })

    expect(JSON.parse(fs.readFileSync(mcpManager.getDefaultConfigPath(), 'utf8')).mcpServers.docs.env.DOCS_TOKEN).toBe('abc')
    await mcpManager.deleteServer('memory')
    const afterDelete = await mcpManager.getEditableServers()
    expect(afterDelete.servers.map(s => s.id)).toEqual(['docs'])
  })
})
