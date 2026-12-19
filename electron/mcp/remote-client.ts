import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { version } from '../../package.json'
import type { MCPResourceDesc, MCPServerConfig, MCPToolDesc } from './mcp-manager'

/** Remote sessions belong to the same manager as local services. No browser or agent relay. */
export async function connectRemote(
  config: MCPServerConfig,
  attach: (client: Client) => void,
  tools: MCPToolDesc[],
  resources: MCPResourceDesc[],
): Promise<void> {
  const url = new URL(config.url ?? '')
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('MCP_CONFIG_INVALID')
  const options = { requestInit: { headers: config.headers, redirect: 'error' as const } }
  const transport = config.transport === 'sse'
    ? new SSEClientTransport(url, options)
    : new StreamableHTTPClientTransport(url, options)
  const client = new Client({ name: 'pagekin', version })
  attach(client)
  const signal = AbortSignal.timeout(15_000)
  const close = () => { void client.close().catch(() => undefined) }
  signal.addEventListener('abort', close, { once: true })
  try {
    await client.connect(transport, { signal })
    const capabilities = client.getServerCapabilities()
    if (capabilities?.tools) {
      let cursor: string | undefined
      do {
        const page = await client.listTools({ cursor }, { signal })
        for (const item of page.tools) tools.push({ ...item, description: item.description ?? '', serverId: config.id })
        cursor = page.nextCursor
      } while (cursor)
    }
    if (capabilities?.resources) {
      let cursor: string | undefined
      do {
        const page = await client.listResources({ cursor }, { signal })
        for (const item of page.resources) resources.push({ ...item, serverId: config.id })
        cursor = page.nextCursor
      } while (cursor)
    }
  } finally {
    signal.removeEventListener('abort', close)
  }
}
