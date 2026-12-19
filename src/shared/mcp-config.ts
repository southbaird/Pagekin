import type { MCPConnectionStatus } from './ipc-channels'

export type MCPTransportType = 'stdio' | 'http' | 'sse'

export type ExternalMCPClientSource = 'claude' | 'antigravity' | 'codex'

export interface EditableMCPServer {
  id: string
  transport: MCPTransportType
  command?: string
  argsCount: number
  /** 仅返回环境变量键名，避免将已保存的密钥传回渲染进程。 */
  envKeys: string[]
  urlOrigin?: string
  headersKeys?: string[]
  disabled: boolean
  status: MCPConnectionStatus
  toolCount: number
  error?: string
}

export interface SaveMCPServerInput {
  id: string
  originalId?: string
  transport: MCPTransportType
  command?: string
  args?: string[]
  keepExistingArgs?: boolean
  env?: Record<string, string>
  keepExistingEnv?: boolean
  url?: string
  keepExistingUrl?: boolean
  headers?: Record<string, string>
  keepExistingHeaders?: boolean
  disabled?: boolean
}

export interface ExternalMCPCandidate {
  source: ExternalMCPClientSource
  sourceLabel: readonly [string, string]
  configPath: string
  id: string
  transport: MCPTransportType
  summary: string
  alreadyConfigured: boolean
}

export interface PagekinBuiltinMCPToolMeta {
  name: string
  title: readonly [string, string, string]
  category: 'settings' | 'skills' | 'project'
  mode: 'read' | 'write'
}

export interface PagekinBuiltinMCPResourceMeta {
  uri: string
  title: readonly [string, string, string]
}

export interface PagekinBuiltinMCPInfo {
  serverName: string
  command: string
  args: string[]
  env: Record<string, string>
  dataRoot: string
  claudeConfigJson: string
  antigravityConfigJson: string
  codexTomlSnippet: string
  tools: PagekinBuiltinMCPToolMeta[]
  resources: PagekinBuiltinMCPResourceMeta[]
}

export interface PagekinBuiltinMCPTestResult {
  success: boolean
  toolCount?: number
  resourceCount?: number
  promptCount?: number
  error?: string
}

export const MCP_SERVER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u

export function isValidMCPServerId(value: unknown): value is string {
  return typeof value === 'string' && MCP_SERVER_ID_PATTERN.test(value.trim())
}

export function parseMCPArgsText(input: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let hasToken = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === '\\')) {
        current += input[i + 1]!
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (quote) throw new Error('MCP_CONFIG_INVALID')
  if (hasToken) args.push(current)
  return args
}

/** 将每行 KEY=VALUE 形式的文本解析为环境变量映射；忽略空行和 # 注释行。 */
export function parseMCPEnvText(input: string, headers = false): Record<string, string> | undefined {
  const env: Record<string, string> = {}
  for (const rawLine of input.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) throw new Error('MCP_CONFIG_INVALID')
    const key = line.slice(0, eq).trim()
    if (!(headers ? /^[A-Za-z0-9_-]+$/u : /^[A-Za-z_][A-Za-z0-9_]*$/u).test(key) || key === '__proto__') throw new Error('MCP_CONFIG_INVALID')
    env[key] = line.slice(eq + 1)
  }
  return Object.keys(env).length > 0 ? env : undefined
}

export const PAGEKIN_BUILTIN_MCP_TOOLS: readonly PagekinBuiltinMCPToolMeta[] = [
  { name: 'pagekin_get_settings', title: ['读取全局设置与分工路由', 'Read global settings & stage routing', '全体設定と工程ごとのモデルを取得'], category: 'settings', mode: 'read' },
  { name: 'pagekin_update_settings', title: ['更新全局设置与默认/分工模型', 'Update global settings & default/stage models', '全体設定とデフォルト・工程別モデルを更新'], category: 'settings', mode: 'write' },
  { name: 'pagekin_list_models', title: ['列出已配置的 AI 模型', 'List configured AI models', '設定済みの AI モデルを一覧表示'], category: 'settings', mode: 'read' },
  { name: 'pagekin_save_api_model', title: ['添加或修改 API 模型配置', 'Add or edit an API model profile', 'API モデルを追加・編集'], category: 'settings', mode: 'write' },
  { name: 'pagekin_test_api_model', title: ['测试 API 模型的文本生成连接', 'Test text generation with an API model', 'API モデルの文章生成をテスト'], category: 'settings', mode: 'write' },
  { name: 'pagekin_list_prompts', title: ['列出自定义全局提示词模板', 'List custom global prompt templates', 'カスタムの全体プロンプトを一覧表示'], category: 'settings', mode: 'read' },
  { name: 'pagekin_get_prompt', title: ['读取指定提示词模板', 'Read a global prompt template', '指定したプロンプトを取得'], category: 'settings', mode: 'read' },
  { name: 'pagekin_save_prompt', title: ['保存全局提示词模板', 'Save a global prompt template', '全体プロンプトを保存'], category: 'settings', mode: 'write' },
  { name: 'pagekin_list_skills', title: ['列出内置与用户写作 Skills（含作品绑定）', 'List built-in & user writing skills (with bindings)', '内蔵・ユーザーの執筆スキルと作品への割り当てを一覧表示'], category: 'skills', mode: 'read' },
  { name: 'pagekin_get_skill', title: ['读取写作 Skill 完整提示词内容', 'Read full writing skill prompt content', '執筆スキルのプロンプト全文を取得'], category: 'skills', mode: 'read' },
  { name: 'pagekin_install_skill', title: ['安装自包含写作 Skill 到全局库', 'Install a self-contained writing skill', '執筆スキルを全体ライブラリに追加'], category: 'skills', mode: 'write' },
  { name: 'pagekin_bind_project_skill', title: ['绑定或解绑作品阶段的写作 Skill', 'Bind or unbind a project stage writing skill', '作品の工程に執筆スキルを割り当て・解除'], category: 'skills', mode: 'write' },
  { name: 'pagekin_list_projects', title: ['列出书房中的小说作品', 'List novel projects in the library', '書斎の作品を表示'], category: 'project', mode: 'read' },
  { name: 'pagekin_get_project_core', title: ['读取作品核心设定、架构与阶段 Skills', 'Read project setup, architecture & stage skills', '作品設定・構成・工程別スキルを取得'], category: 'project', mode: 'read' },
  { name: 'pagekin_update_project_core', title: ['更新作品设定、大纲或创作指导', 'Update project setup, outline or guidance', '作品設定・あらすじ・執筆指針を更新'], category: 'project', mode: 'write' },
  { name: 'pagekin_list_characters', title: ['读取作品角色卡与动态状态', 'List character cards & current states', '人物カードと現在の状態を取得'], category: 'project', mode: 'read' },
  { name: 'pagekin_upsert_characters', title: ['批量写入或更新角色卡与关系图谱', 'Create or update character cards & relationships', '人物カードと相関図を一括更新'], category: 'project', mode: 'write' },
  { name: 'pagekin_list_blueprints', title: ['读取章节细纲与蓝图', 'List chapter blueprints', '章の詳細プロットと設計図を取得'], category: 'project', mode: 'read' },
  { name: 'pagekin_upsert_blueprints', title: ['批量写入或更新章节蓝图', 'Create or update chapter blueprints', '章の設計図を一括更新'], category: 'project', mode: 'write' },
  { name: 'pagekin_get_plot_tree', title: ['读取剧情树快照与来源状态', 'Read the story timeline and its source status', 'プロットツリーと参照元を取得'], category: 'project', mode: 'read' },
  { name: 'pagekin_list_foreshadowing', title: ['读取伏笔线索、回收安排与确认记录', 'List foreshadowing threads, schedules, and confirmed events', '伏線と回収計画・確認記録を取得'], category: 'project', mode: 'read' },
  { name: 'pagekin_get_knowledge_status', title: ['查看知识库文档数、分块数与检索索引状态', 'Inspect knowledge base stats & retrieval index status', 'ナレッジベースの文書数・チャンク数・索引の状態を確認'], category: 'project', mode: 'read' },
  { name: 'pagekin_list_knowledge_documents', title: ['列出作品知识库资料（区分导入资料与定稿章节）', 'List knowledge base documents (imported & finalized chapters)', 'ナレッジ資料と確定済みの章を一覧表示'], category: 'project', mode: 'read' },
  { name: 'pagekin_read_knowledge_document', title: ['读取知识库指定资料的完整原文', 'Read the full text of a knowledge base document', '指定した資料の全文を取得'], category: 'project', mode: 'read' },
  { name: 'pagekin_search_knowledge', title: ['在知识库中按字词或语义搜索相关段落', 'Search passages in the knowledge base (keyword or semantic)', 'キーワードや意味で資料の段落を検索'], category: 'project', mode: 'read' },
  { name: 'pagekin_import_knowledge_document', title: ['向作品知识库导入新的参考资料', 'Import a new document into the knowledge base', 'ナレッジベースに参考資料を追加'], category: 'project', mode: 'write' },
  { name: 'pagekin_update_knowledge_document', title: ['修改已导入知识库资料并自动更新检索索引', 'Update an imported knowledge document and reindex', '既存資料を更新して再索引'], category: 'project', mode: 'write' },
  { name: 'pagekin_delete_knowledge_document', title: ['删除已导入的知识库资料及其检索记录', 'Delete an imported knowledge base document', 'ナレッジ資料と検索索引を削除'], category: 'project', mode: 'write' },
  { name: 'pagekin_backfill_knowledge_vectors', title: ['按当前检索模型补全或重建知识库语义向量索引', 'Backfill or rebuild semantic vectors for the knowledge base', '現在の検索モデルでベクトル索引を補完・再構築'], category: 'project', mode: 'write' },
  { name: 'pagekin_list_chapters', title: ['列出章节草稿与定稿记录', 'List chapter drafts & finalized versions', '章の下書きと確定稿を一覧表示'], category: 'project', mode: 'read' },
  { name: 'pagekin_list_chapter_versions', title: ['查看指定章节的版本历史', 'List version history for a chapter', '指定した章の版履歴を表示'], category: 'project', mode: 'read' },
  { name: 'pagekin_read_chapter', title: ['读取章节正文或指定历史版本', 'Read chapter prose or a specific historical version', '章の本文または過去の版を取得'], category: 'project', mode: 'read' },
  { name: 'pagekin_save_chapter', title: ['保存或更新指定章节草稿正文', 'Create or update a chapter draft', '章の下書きを作成・更新'], category: 'project', mode: 'write' },
]

export const PAGEKIN_BUILTIN_MCP_RESOURCES: readonly PagekinBuiltinMCPResourceMeta[] = [
  { uri: 'pagekin://settings', title: ['书童全局设置与分工路由', 'Pagekin global settings & stage routing', '全体設定と工程別モデル'] },
  { uri: 'pagekin://models', title: ['已配置的模型清单（脱敏）', 'Configured models (redacted)', '設定済みモデルの一覧（機密情報は除外）'] },
  { uri: 'pagekin://skills', title: ['写作 Skills 目录与元数据', 'Writing skills catalog & metadata', '執筆スキルの一覧と情報'] },
  { uri: 'pagekin://projects', title: ['最近打开的作品清单', 'Recent novel projects', '最近開いた作品'] },
]

function quoteTomlString(value: string): string {
  return JSON.stringify(value)
}

export function buildBuiltinMCPClientSnippets(input: {
  serverName: string
  command: string
  args: readonly string[]
  env: Readonly<Record<string, string>>
}): {
  claudeConfigJson: string
  antigravityConfigJson: string
  codexTomlSnippet: string
} {
  const entry = {
    command: input.command,
    args: [...input.args],
    env: { ...input.env },
  }
  const jsonBlock = JSON.stringify({
    mcpServers: {
      [input.serverName]: entry,
    },
  }, null, 2)

  const envLines = Object.entries(input.env).map(
    ([key, value]) => `${key} = ${quoteTomlString(value)}`,
  )
  const tomlLines = [
    `[mcp_servers.${input.serverName}]`,
    `command = ${quoteTomlString(input.command)}`,
    `args = [${input.args.map(quoteTomlString).join(', ')}]`,
    ...(envLines.length > 0 ? ['', `[mcp_servers.${input.serverName}.env]`, ...envLines] : []),
  ]

  return {
    claudeConfigJson: jsonBlock,
    antigravityConfigJson: jsonBlock,
    codexTomlSnippet: tomlLines.join('\n'),
  }
}
