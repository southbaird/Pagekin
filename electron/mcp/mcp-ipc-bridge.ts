import { IPC_HANDLER_FAILED, registeredErrorCode } from '../../src/i18n/app-errors'
import { failureCode, type WireFailure } from '../../src/shared/failure'
import { handle } from '../ipc/handle'
import type { ExternalMCPClientSource, SaveMCPServerInput } from '../../src/shared/mcp-config'
import { mcpManager } from './mcp-manager'
import type { UsageQuery } from '../../src/shared/protocol-usage'
import { getGlobalDataRoot } from '../services/app-data-locator'
import { readProtocolUsage } from '../services/protocol-usage'
import {
  getBuiltinMCPServerInfo,
  testBuiltinMCPServer,
} from './builtin-mcp-launch'

function mcpFailure(error: unknown): WireFailure {
  const code = failureCode(registeredErrorCode(error))
  return { code: code ?? IPC_HANDLER_FAILED }
}

export function registerMCPHandlers(): void {
  handle('usage:report', (_event, query: UsageQuery) => readProtocolUsage(getGlobalDataRoot(), query))
  handle('mcp:load-config', async () => {
    try {
      const result = await mcpManager.loadConfig()
      if (result.status === 'error') return { success: false, status: result.status, servers: result.servers, failure: mcpFailure(result.error) }
      return { success: true, ...result }
    } catch {
      return { success: false, status: 'error' as const, servers: [], failure: { code: 'MCP_CONFIG_INVALID' } }
    }
  })

  handle('mcp:connect', async (_event, serverId: string) => {
    try {
      await mcpManager.connect(serverId)
      return { success: true }
    } catch {
      return { success: false, failure: { code: 'MCP_CONNECT_FAILED' } }
    }
  })

  handle('mcp:disconnect', async (_event, serverId: string) => {
    try {
      await mcpManager.disconnect(serverId)
      return { success: true }
    } catch (error) {
      return { success: false, failure: mcpFailure(error) }
    }
  })

  handle('mcp:disconnect-all', async () => {
    try {
      await mcpManager.disconnectAll()
      return { success: true }
    } catch (error) {
      return { success: false, failure: mcpFailure(error) }
    }
  })

  handle('mcp:list-tools', async () => {
    return mcpManager.getAllTools()
  })

  handle('mcp:list-resources', async () => {
    return mcpManager.getAllResources()
  })

  handle('mcp:call-tool', async (_event, serverId: string, toolName: string, args: Record<string, unknown>) => {
    const { success, content, error } = await mcpManager.callTool(serverId, toolName, args)
    return success ? { success, content } : { success, content, failure: mcpFailure(error) }
  })

  handle('mcp:get-servers-status', async () => {
    return mcpManager.getServersStatus()
  })

  handle('mcp:get-config-path', async () => {
    return mcpManager.getDefaultConfigPath()
  })

  // ===== 新版设置页与内置 MCP Server 通道（经 handle() 登记受控失败处理） =====
  handle('mcp:list-editable-servers', async () => {
    return await mcpManager.getEditableServers()
  })

  handle('mcp:save-server', async (_event, input: SaveMCPServerInput) => {
    try {
      const result = await mcpManager.saveServer(input)
      if (result.status === 'error') {
        return { success: false, error: result.error ?? 'MCP_CONFIG_INVALID' }
      }
      return { success: true }
    } catch (error) {
      const code = error instanceof Error ? error.message : 'MCP_CONFIG_INVALID'
      return { success: false, error: code }
    }
  })

  handle('mcp:delete-server', async (_event, serverId: string) => {
    try {
      await mcpManager.deleteServer(serverId)
      return { success: true }
    } catch {
      return { success: false, error: 'MCP_CONFIG_INVALID' }
    }
  })

  handle('mcp:get-builtin-server-info', async () => {
    return getBuiltinMCPServerInfo()
  })

  handle('mcp:test-builtin-server', async () => {
    return await testBuiltinMCPServer()
  })

  handle('mcp:discover-external-configs', async () => {
    return mcpManager.discoverExternalConfigs()
  })

  handle('mcp:import-external-server', async (_event, source: ExternalMCPClientSource, serverId: string) => {
    return await mcpManager.importExternalServer(source, serverId)
  })


  console.log('[MCP] IPC 处理器已注册')
}
