import { Console } from 'node:console'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import type { JsonRpcRequest } from './pagekin-mcp-core'
import { stubElectron } from '../services/worker-electron-stub'

// stdout belongs exclusively to JSON-RPC, including when a shared service logs.
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr })

// 独立 MCP 进程通过 ELECTRON_RUN_AS_NODE=1 以纯 Node 运行，无法加载 Electron 运行时模块。
// 先安装 electron 空桩再动态导入核心模块，避免共享仓库分包中的顶层 `from 'electron'` 导致启动失败。
stubElectron([
  'app',
  'BrowserWindow',
  'contextBridge',
  'dialog',
  'ipcMain',
  'ipcRenderer',
  'nativeImage',
  'net',
  'Notification',
  'safeStorage',
  'shell',
  'utilityProcess',
  'webFrame',
])

function resolveDefaultDataRoot(): string {
  const fromEnv = process.env.AI_NOVEL_APP_DATA_HOME?.trim()
  if (fromEnv) return path.resolve(fromEnv)

  const home = os.homedir()
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    return path.join(appData, 'ai-novel-writer-data')
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'ai-novel-writer-data')
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config')
  return path.join(xdgConfig, 'ai-novel-writer-data')
}

const corePromise = import('./pagekin-mcp-core').then(
  ({ PagekinMCPServerCore }) => new PagekinMCPServerCore({ dataRoot: resolveDefaultDataRoot() }),
)

let pending = Promise.resolve()

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let parsed: JsonRpcRequest
  try {
    parsed = JSON.parse(trimmed) as JsonRpcRequest
  } catch {
    process.stdout.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    })}\n`)
    return
  }

  pending = pending.then(async () => {
    try {
      const core = await corePromise
      const response = await core.handleRequest(parsed)
      if (response) {
        process.stdout.write(`${JSON.stringify(response)}\n`)
      }
    } catch (error) {
      const id = parsed?.id ?? null
      process.stdout.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
      })}\n`)
    }
  })
})

rl.on('close', () => {
  void pending.finally(() => {
    process.stdout.write('', () => process.exit(0))
  })
})
