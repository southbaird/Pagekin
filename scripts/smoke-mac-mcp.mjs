import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { parse as parseToml } from 'smol-toml'
import { createProject } from './redesign/pages/bookshelf.mjs'
import { openChapter, dismissMigrationNotice, waitForStage } from './redesign/pages/stage.mjs'

const bundle = path.resolve(process.argv[2] ?? 'release/latest/书童.app')
const executablePath = path.join(bundle, 'Contents/MacOS', path.basename(bundle, '.app'))
assert.ok(fs.existsSync(executablePath))
const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pagekin-mac-mcp-'))
const [home, canonical, legacy, userData, projects] = ['home', 'canonical', 'legacy', 'profile', 'books'].map(name => {
  const dir = path.join(temp, name)
  fs.mkdirSync(dir)
  return dir
})
const env = { ...process.env, HOME: home, AI_NOVEL_APP_DATA_HOME: canonical, AI_NOVEL_LEGACY_SOURCE_HOME: legacy, AI_NOVEL_VELA_HOME: legacy }
for (const key of ['ELECTRON_RUN_AS_NODE', 'VITE_DEV_SERVER_URL', 'AI_NOVEL_SMOKE_OPEN_PROJECT', 'AI_NOVEL_SMOKE_PROJECT_MARKER']) delete env[key]
let app
let page
const client = new Client({ name: 'pagekin-mac-smoke', version: '1.0' })
const invoke = (channel, ...args) => page.evaluate(([name, ...values]) => window.aiNovelAPI.invoke(name, ...values), [channel, ...args])
const button = name => page.getByRole('button', { name, exact: true })
const call = async (name, args = {}) => {
  const response = await client.callTool({ name, arguments: args })
  assert.ok(!response.isError, name + ' ' + response.content[0].text)
  return JSON.parse(response.content[0].text)
}


// Exercise both real transports on loopback. No external account or credentials.
async function verifyRemoteClients() {
  const makeEcho = () => {
    const server = new Server({ name: 'echo', version: '1' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
    }))
    server.setRequestHandler(CallToolRequestSchema, async request => ({
      content: [{ type: 'text', text: request.params.arguments.message }],
    }))
    return server
  }
  const events = makeEcho()
  let stream
  const http = createServer(async (req, res) => {
    try {
      if (req.headers['x-pagekin-qa'] !== 'local') {
        res.writeHead(403).end()
      } else if (req.url === '/mcp') {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
        const server = makeEcho()
        res.on('close', () => { void server.close() })
        await server.connect(transport)
        await transport.handleRequest(req, res)
      } else if (req.url === '/sse') {
        stream = new SSEServerTransport('/messages', res)
        await events.connect(stream)
      } else if (req.url.startsWith('/messages?') && stream) {
        await stream.handlePostMessage(req, res)
      } else {
        res.writeHead(404).end()
      }
    } catch (error) {
      if (!res.headersSent) res.writeHead(500)
      res.end()
      console.error(error)
    }
  })
  await new Promise((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    for (const transport of ['http', 'sse']) {
      const id = 'echo-' + transport
      const url = 'http://127.0.0.1:' + http.address().port + (transport === 'http' ? '/mcp' : '/sse')
      const headers = { 'X-Pagekin-QA': 'local' }
      assert.deepEqual(await invoke('mcp:save-server', { id, url, transport, headers }), { success: true })
      assert.deepEqual(await invoke('mcp:connect', id), { success: true }, transport)
      const tools = await invoke('mcp:list-tools')
      assert.ok(tools.some(tool => tool.serverId === id && tool.name === 'echo'))
      const message = '你好，雨港 ' + transport
      assert.deepEqual(await invoke('mcp:call-tool', id, 'echo', { message }), { success: true, content: message })
      assert.equal((await invoke('mcp:disconnect', id)).success, true)
      assert.equal((await invoke('mcp:delete-server', id)).success, true)
      console.log('Authenticated local ' + transport + ' echo passed')
    }
  } finally {
    await events.close()
    http.close()
    http.closeAllConnections()
  }
}

try {
  app = await electron.launch({ executablePath, args: ['--user-data-dir=' + userData, '--lang=zh-CN'], env, timeout: 30_000 })
  page = await app.firstWindow()
  page.setDefaultTimeout(12_000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData)
  await waitForStage(page)
  await dismissMigrationNotice(page)
  assert.equal(await page.locator('.stage-window-controls').count(), 0)
  await button('设置').click()
  await button('MCP 服务').click()
  await button('检测内置服务').click()
  await page.locator('.stage-mcp-test-banner').waitFor()
  assert.equal(await page.locator('.stage-mcp-test-banner[data-ok]').count(), 1)
  console.log(await page.locator('.stage-mcp-test-banner').innerText())
  const info = await invoke('mcp:get-builtin-server-info')
  assert.equal(info.command, executablePath)
  assert.ok(info.dataRoot.startsWith(canonical + path.sep))
  const spec = parseToml(await page.locator('.stage-mcp-code').first().innerText()).mcp_servers.pagekin
  assert.deepEqual(JSON.parse(JSON.stringify(spec)), JSON.parse(info.claudeConfigJson).mcpServers.pagekin)
  if (process.env.PAGEKIN_QA_SCREENSHOT) await page.screenshot({ path: process.env.PAGEKIN_QA_SCREENSHOT })
  await client.connect(new StdioClientTransport(spec), { timeout: 12_000 })
  await client.ping()
  assert.deepEqual((await client.listTools()).tools.map(item => item.name), info.tools.map(item => item.name))
  assert.deepEqual((await client.listResources()).resources.map(item => item.uri), info.resources.map(item => item.uri))
  const prompts = (await client.listPrompts()).prompts
  assert.ok(prompts.length)
  assert.ok((await client.getPrompt({ name: prompts[0].name })).messages.length)
  const apiKey = 'fictional-smoke-credential'
  const model = await call('pagekin_save_api_model', { provider: 'gemini', modelName: 'gemini-3.8-flash', apiKey })
  assert.equal(model.model.hasApiKey, true)
  assert.ok(!JSON.stringify(model).includes(apiKey))
  const profiles = await client.readResource({ uri: 'pagekin://models' })
  assert.ok(!JSON.stringify(profiles).includes(apiKey))
  assert.ok(JSON.stringify(profiles).includes(model.model.id))
  console.log('Prompt and redacted model resource passed')
  assert.equal((await call('pagekin_list_projects')).count, 0)
  await button('返回书房').click()
  await app.evaluate(({ dialog }, directory) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] })
  }, projects)
  await createProject(page, '雨港')
  const books = await call('pagekin_list_projects')
  assert.equal(books.count, 1)
  const projectPath = books.projects[0].path
  assert.ok(projectPath.startsWith(projects + path.sep))
  await call('pagekin_update_project_core', { projectPath, updates: { genre: '悬疑', totalChapters: 12 } })
  assert.equal((await call('pagekin_get_project_core', { projectPath })).core.genre, '悬疑')
  await call('pagekin_upsert_blueprints', { projectPath, blueprints: [{ chapterNumber: 1, title: '归潮', purpose: '灯船进港' }] })
  const chapter = { projectPath, chapterNumber: 1, content: '海雾散了，灯船进港。' }
  assert.equal((await call('pagekin_save_chapter', chapter)).version, 1)
  assert.equal((await call('pagekin_read_chapter', chapter)).chapter.content, chapter.content)
  await page.locator('[data-stage="blueprint"]').filter({ hasText: '1 / 12' }).waitFor()
  await openChapter(page, 1)
  await page.getByText(chapter.content, { exact: true }).first().waitFor()
  chapter.content = '海雾散了，第一艘灯船进港。'
  await call('pagekin_save_chapter', chapter)
  await page.getByText(chapter.content, { exact: true }).first().waitFor()
  console.log('Book, blueprint, chapter and live refresh passed')
  const doc = await call('pagekin_import_knowledge_document', {
    projectPath, fileName: '港口资料.md', content: '雨港最早的灯船是 Seafoam 号。', skipEmbedding: true,
  })
  assert.ok(doc.imported)
  const search = await call('pagekin_search_knowledge', { projectPath, query: 'Seafoam', mode: 'fts' })
  assert.equal(search.modeUsed, 'fts')
  assert.ok(search.count >= 1)
  console.log('Knowledge import and full-text search passed')
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const action = Menu.getApplicationMenu().items[0].submenu.items.find(item => item.accelerator === 'Command+,')
    action.click(undefined, BrowserWindow.getFocusedWindow())
  })
  await button('MCP 服务').click()
  await button('调用记录').click()
  await page.locator('.stage-usage tbody tr').first().waitFor()
  await button('返回 MCP 服务').click()
  const saved = await invoke('mcp:save-server', { id: 'local-test', transport: 'stdio', ...spec })
  assert.equal(saved.success, true)
  const editable = await invoke('mcp:list-editable-servers')
  assert.equal(editable.servers[0].argsCount, spec.args.length)
  assert.ok(!JSON.stringify(editable).includes('pagekin-mcp-server.js'))
  await button('刷新').click()
  await button('连接').click()
  await button('查看工具').click()
  await page.locator('.stage-mcp-tool').filter({ hasText: 'pagekin_list_projects' }).locator('summary').click()
  await button('调用工具').click()
  await page.locator('.stage-mcp-tool [role=status]').filter({ hasText: '雨港' }).waitFor()
  await button('断开').click()
  await button('连接').waitFor()
  assert.equal((await invoke('mcp:delete-server', 'local-test')).success, true)
  console.log('Native settings shortcut, activity log, outbound stdio tool call and disconnect passed')
  await verifyRemoteClients()
  assert.deepEqual(errors, [])
} catch (error) {
  if (page && !page.isClosed()) console.error((await page.locator('body').innerText()).slice(0, 1200))
  throw error
} finally {
  await client.close()
  if (app) await app.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
