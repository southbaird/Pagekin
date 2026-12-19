import { version } from '../../package.json'
import path from 'node:path'
import * as electron from 'electron'
import {
  buildBuiltinMCPClientSnippets,
  PAGEKIN_BUILTIN_MCP_RESOURCES,
  PAGEKIN_BUILTIN_MCP_TOOLS,
  type PagekinBuiltinMCPInfo,
  type PagekinBuiltinMCPTestResult,
} from '../../src/shared/mcp-config'
import { assertGlobalDataReady, VELA_HOME } from '../services/app-data-locator'

const BUILTIN_SERVER_NAME = 'pagekin'

export interface BuiltinMCPLaunchSpec {
  serverName: string
  command: string
  args: string[]
  env: Record<string, string>
  dataRoot: string
}

/** 解析当前运行时启动 Pagekin 内置 MCP Server 所需的命令、脚本路径与环境变量。 */
export function resolveBuiltinMCPServerLaunch(): BuiltinMCPLaunchSpec {
  assertGlobalDataReady()
  const isPackaged = Boolean((electron as { app?: { isPackaged?: boolean } }).app?.isPackaged)
  const scriptPath = isPackaged
    ? path.join(process.resourcesPath, 'app.asar', 'dist-electron', 'pagekin-mcp-server.js')
    : path.join(process.env.APP_ROOT || process.cwd(), 'dist-electron', 'pagekin-mcp-server.js')

  const env: Record<string, string> = {
    ELECTRON_RUN_AS_NODE: '1',
    // Resolve the current generation on each launch, including after a migration.
    AI_NOVEL_APP_DATA_HOME: path.basename(path.dirname(VELA_HOME)) === 'generations'
      ? path.dirname(path.dirname(VELA_HOME)) : VELA_HOME,
  }

  return {
    serverName: BUILTIN_SERVER_NAME,
    command: process.execPath,
    args: [scriptPath],
    env,
    dataRoot: VELA_HOME,
  }
}

export function getBuiltinMCPServerInfo(): PagekinBuiltinMCPInfo {
  const launch = resolveBuiltinMCPServerLaunch()
  const snippets = buildBuiltinMCPClientSnippets(launch)
  return {
    ...launch,
    ...snippets,
    tools: [...PAGEKIN_BUILTIN_MCP_TOOLS],
    resources: [...PAGEKIN_BUILTIN_MCP_RESOURCES],
  }
}

/** 实测拉起内置 Pagekin MCP Server 并完成 initialize + tools/list + resources/list + prompts/list 握手。 */
export async function testBuiltinMCPServer(timeoutMs = 10_000): Promise<PagekinBuiltinMCPTestResult> {
  const signal = AbortSignal.timeout(timeoutMs)
  try {
    const launch = resolveBuiltinMCPServerLaunch()
    const [{ Client }, { StdioClientTransport }] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/client/stdio.js'),
    ])
    const client = new Client({ name: 'pagekin-self-test', version })
    try {
      await client.connect(new StdioClientTransport({ ...launch, stderr: 'ignore' }), { signal })
      const [{ tools }, { resources }, { prompts }] = await Promise.all([
        client.listTools({}, { signal }),
        client.listResources({}, { signal }),
        client.listPrompts({}, { signal }),
      ])
      if (PAGEKIN_BUILTIN_MCP_TOOLS.some(entry => !tools.some(tool => tool.name === entry.name))
        || PAGEKIN_BUILTIN_MCP_RESOURCES.some(entry => !resources.some(item => item.uri === entry.uri))) {
        return { success: false, error: 'MCP_CONNECT_FAILED' }
      }
      return { success: true, toolCount: tools.length, resourceCount: resources.length, promptCount: prompts.length }
    } finally {
      await client.close().catch(() => undefined)
    }
  } catch {
    return { success: false, error: signal.aborted ? 'MCP_REQUEST_TIMEOUT' : 'MCP_CONNECT_FAILED' }
  }
}
