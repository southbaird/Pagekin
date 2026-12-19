import { useEffect, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  History,
  Check,
  ChevronDown,
  Copy,
  Download,
  MoreHorizontal,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Server,
  BookOpen,
  Unplug,
  Wrench,
} from 'lucide-react'
import type { MCPToolDescription } from '../../../shared/ipc-channels'
import {
  isValidMCPServerId,
  parseMCPArgsText,
  parseMCPEnvText,
  type EditableMCPServer,
  type ExternalMCPCandidate,
  type MCPTransportType,
  type PagekinBuiltinMCPInfo,
  type PagekinBuiltinMCPTestResult,
  type SaveMCPServerInput,
} from '../../../shared/mcp-config'
import { ipc } from '../../../services/ipc-client'
import { caughtFailure, failureText, resultFailure } from '../../../i18n/app-errors'
import { note, type Failure } from '../../../shared/failure'
import { currentInterfaceLocale, useLocaleStore } from '../../../stores/locale-store'
import { leaveSettings, useUnsavedSettings } from '../../settings/unsaved-settings'
import { Button } from '../../ui/Button'
import { DangerConfirm } from '../../ui/DangerConfirm'
import { Input } from '../../ui/Input'
import { Label } from '../../ui/Label'
import { Menu } from '../../ui/Menu'
import { NativeSelect } from '../../ui/NativeSelect'
import ProtocolLog from '../usage/ProtocolLog'
import type { UsagePeriod } from '../../../shared/protocol-usage'
import McpTool from './McpTool'

type ClientSnippetTab = 'claude' | 'antigravity' | 'codex'

interface ServerDraft {
  originalId?: string
  id: string
  transport: MCPTransportType
  command: string
  argsText: string
  keepExistingArgs: boolean
  envText: string
  keepExistingEnv: boolean
  existingEnvCount: number
  url: string
  headersText: string
  keepExistingHeaders: boolean
  existingHeadersCount: number
  disabled: boolean
}

function emptyDraft(): ServerDraft {
  return {
    id: '',
    transport: 'stdio',
    command: '',
    argsText: '',
    keepExistingArgs: false,
    envText: '',
    keepExistingEnv: false,
    existingEnvCount: 0,
    url: '',
    headersText: '',
    keepExistingHeaders: false,
    existingHeadersCount: 0,
    disabled: false,
  }
}

function draftFromServer(server: EditableMCPServer): ServerDraft {
  return {
    originalId: server.id,
    id: server.id,
    transport: server.transport,
    command: server.command ?? '',
    argsText: '',
    keepExistingArgs: server.argsCount > 0,
    envText: '',
    keepExistingEnv: server.envKeys.length > 0,
    existingEnvCount: server.envKeys.length,
    url: '',
    headersText: '',
    keepExistingHeaders: (server.headersKeys?.length ?? 0) > 0,
    existingHeadersCount: server.headersKeys?.length ?? 0,
    disabled: server.disabled,
  }
}

export default function McpSection({ header }: { header: (action: ReactNode) => ReactNode }) {
  const text = useLocaleStore(s => s.text)

  const [builtinInfo, setBuiltinInfo] = useState<PagekinBuiltinMCPInfo | null>(null)
  const [snippetTab, setSnippetTab] = useState<ClientSnippetTab>('codex')
  const [copiedTab, setCopiedTab] = useState<ClientSnippetTab | null>(null)
  const [testingBuiltin, setTestingBuiltin] = useState(false)
  const [builtinTest, setBuiltinTest] = useState<(PagekinBuiltinMCPTestResult & { failure?: Failure }) | null>(null)
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false)
  const [history, setHistory] = useState(false)
  const [period, setPeriod] = useState<UsagePeriod>('week')
  const [operationError, setOperationError] = useState<string | null>(null)
  const [servers, setServers] = useState<EditableMCPServer[]>([])
  const [tools, setTools] = useState<MCPToolDescription[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)

  const [draft, setDraft] = useState<ServerDraft | null>(null)
  const [draftOriginal, setDraftOriginal] = useState('')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [busyServerId, setBusyServerId] = useState<string | null>(null)
  const [expandedServerId, setExpandedServerId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<EditableMCPServer | null>(null)

  const [importOpen, setImportOpen] = useState(false)
  const [importing, setImporting] = useState(false)
  const [candidates, setCandidates] = useState<ExternalMCPCandidate[]>([])

  useUnsavedSettings(draft !== null && JSON.stringify(draft) !== draftOriginal)
  const editing = draft !== null
  useEffect(() => {
    document.querySelector('.stage-set-body')?.scrollTo({ top: 0 })
  }, [editing, history])

  useEffect(() => {
    let active = true
    if (!ipc.isElectron) {
      Promise.resolve().then(() => {
        if (active) setLoading(false)
      })
      return () => { active = false }
    }
    void Promise.all([
      ipc.invoke('mcp:get-builtin-server-info').catch(() => null),
      ipc.invoke('mcp:list-editable-servers').catch(() => ({ success: false, servers: [], configPath: '', error: 'MCP_CONFIG_INVALID' })),
      ipc.invoke('mcp:list-tools').catch(() => [] as MCPToolDescription[]),
    ]).then(([info, listRes, listedTools]) => {
      if (!active) return
      if (info) setBuiltinInfo(info)
      if (listRes.success) {
        setServers(listRes.servers)
        setLoadError(null)
      } else {
        setServers([])
        setLoadError(failureText(
          currentInterfaceLocale(),
          resultFailure(listRes),
          { fallback: note('MCP 配置加载失败', 'Could not load MCP configuration', 'MCP の設定を読み込めませんでした。') },
        ))
      }
      setTools(Array.isArray(listedTools) ? listedTools : [])
      setLoading(false)
    })
    return () => { active = false }
  }, [refreshTick, text])

  const triggerRefresh = () => {
    setLoading(true)
    setRefreshTick(n => n + 1)
  }

  const handleTestBuiltin = async () => {
    setTestingBuiltin(true)
    setBuiltinTest(null)
    try {
      const result = await ipc.invoke('mcp:test-builtin-server')
      setBuiltinTest(result)
    } catch (error) {
      setBuiltinTest({ success: false, failure: caughtFailure(error) })
    } finally {
      setTestingBuiltin(false)
    }
  }

  const activeSnippet = builtinInfo
    ? snippetTab === 'codex'
      ? builtinInfo.codexTomlSnippet
      : snippetTab === 'antigravity'
        ? builtinInfo.antigravityConfigJson
        : builtinInfo.claudeConfigJson
    : ''

  const handleCopySnippet = async () => {
    if (!activeSnippet) return
    try {
      await navigator.clipboard.writeText(activeSnippet)
      setCopiedTab(snippetTab)
      window.setTimeout(() => setCopiedTab(current => current === snippetTab ? null : current), 2000)
    } catch {
      // 剪贴板不可用时用户仍可直接手动选中复制代码块。
    }
  }

  const startNewServer = () => {
    const next = emptyDraft()
    setDraft(next)
    setDraftOriginal(JSON.stringify(next))
    setFormError(null)
  }

  const startEditServer = (server: EditableMCPServer) => {
    const next = draftFromServer(server)
    setDraft(next)
    setDraftOriginal(JSON.stringify(next))
    setFormError(null)
  }

  const handleSaveServer = async () => {
    if (!draft) return
    const id = draft.id.trim()
    if (!isValidMCPServerId(id)) {
      setFormError(text('服务器标识仅支持字母、数字、点、下划线和连字符。', 'Server ID must use letters, digits, dots, underscores, or hyphens.', 'サーバー ID には英数字、ピリオド、アンダースコア、ハイフンを使用できます。'))
      return
    }
    const payload: SaveMCPServerInput = {
      id,
      ...(draft.originalId ? { originalId: draft.originalId } : {}),
      transport: draft.transport,
      disabled: draft.disabled,
    }
    if (servers.some(server => server.id === id && id !== draft.originalId)) {
      setFormError(text('这个标识已被使用。', 'This ID is already used.', 'この ID は使用中です。'))
      return
    }
    const previous = servers.find(server => server.id === draft.originalId)
    try {
      if (draft.transport === 'stdio') {
        if (!draft.command.trim()) {
          setFormError(text('请填写 stdio 启动命令。', 'Enter a stdio launch command.', 'stdio の起動コマンドを入力してください。'))
          return
        }
        payload.command = draft.command.trim()
        if (draft.keepExistingArgs) {
          if (previous?.command !== payload.command) {
            setFormError(text('启动命令已变更，请重新填写参数。', 'Re-enter arguments for the new command.', '新しいコマンドの引数を再入力してください。'))
            return
          }
          payload.keepExistingArgs = true
        } else payload.args = parseMCPArgsText(draft.argsText)
        const parsedEnv = parseMCPEnvText(draft.envText)
        if (parsedEnv) payload.env = parsedEnv
        else if (draft.keepExistingEnv) {
          if (previous?.command !== payload.command || (!payload.keepExistingArgs && (previous.argsCount || payload.args?.length))) {
            setFormError(text('命令或参数已变更，请重新填写环境变量。', 'The command or arguments changed. Re-enter the environment variables.', 'コマンドまたは引数が変わりました。環境変数を再入力してください。'))
            return
          }
          payload.keepExistingEnv = true
        }
      } else {
        const url = draft.url.trim()
        if (!url && previous && previous.transport !== 'stdio') {
          payload.keepExistingUrl = true
        } else if (!/^https?:\/\//iu.test(url)) {
          setFormError(text('请填写以 http:// 或 https:// 开头的服务端地址。', 'Enter a server URL starting with http:// or https://.', 'http:// または https:// で始まるサーバー URL を入力してください。'))
          return
        } else payload.url = url
        const parsedHeaders = parseMCPEnvText(draft.headersText, true)
        if (parsedHeaders) payload.headers = parsedHeaders
        else if (draft.keepExistingHeaders) {
          if (!payload.keepExistingUrl) {
            setFormError(text('地址已变更，请重新填写请求头。', 'The URL changed. Re-enter the headers.', 'URL が変わりました。ヘッダーを再入力してください。'))
            return
          }
          payload.keepExistingHeaders = true
        }
      }
    } catch {
      setFormError(text('请检查参数引号和每行 KEY=VALUE 的格式。', 'Check argument quotes and KEY=VALUE lines.', '引数の引用符と KEY=VALUE の形式を確認してください。'))
      return
    }

    setSaving(true)
    setFormError(null)
    try {
      const result = await ipc.invoke('mcp:save-server', payload)
      if (!result.success) {
        setFormError(failureText(
          currentInterfaceLocale(),
          resultFailure(result),
          { fallback: note('保存 MCP 配置失败', 'Could not save MCP server', 'MCP サーバーの設定を保存できませんでした。') },
        ))
        return
      }
      setDraft(null)
      triggerRefresh()
    } catch (error) {
      setFormError(failureText(
        currentInterfaceLocale(),
        caughtFailure(error),
        { fallback: note('保存 MCP 配置失败', 'Could not save MCP server', 'MCP サーバーの設定を保存できませんでした。') },
      ))
    } finally {
      setSaving(false)
    }
  }

  const handleConnectToggle = async (server: EditableMCPServer) => {
    setBusyServerId(server.id)
    setOperationError(null)
    try {
      if (server.status === 'connected') {
        await ipc.invoke('mcp:disconnect', server.id)
      } else {
        const res = await ipc.invoke('mcp:connect', server.id)
        if (!res.success) {
          setOperationError(failureText(
            currentInterfaceLocale(),
            resultFailure(res),
            { fallback: note('连接 MCP 服务器失败', 'Could not connect to the MCP server', 'MCP サーバーに接続できませんでした。') },
          ))
        }
      }
      triggerRefresh()
    } catch {
      setOperationError(text('操作失败，请刷新后重试。', 'Refresh and try again.', '更新してもう一度お試しください。'))
    } finally {
      setBusyServerId(null)
    }
  }

  const handleDeleteServer = async (server: EditableMCPServer) => {
    setDeleting(null)
    setBusyServerId(server.id)
    try {
      const result = await ipc.invoke('mcp:delete-server', server.id)
      setOperationError(result.success ? null : text('删除失败', 'Could not delete server', '削除できませんでした'))
      triggerRefresh()
    } catch {
      setOperationError(text('操作失败，请刷新后重试。', 'Refresh and try again.', '更新してもう一度お試しください。'))
    } finally {
      setBusyServerId(null)
    }
  }

  const handleScanExternal = async () => {
    setImportOpen(true)
    setImporting(true)
    try {
      const found = await ipc.invoke('mcp:discover-external-configs')
      setCandidates(Array.isArray(found) ? found : [])
    } catch {
      setCandidates([])
    } finally {
      setImporting(false)
    }
  }

  const handleImportCandidate = async (candidate: ExternalMCPCandidate) => {
    setImporting(true)
    try {
      const res = await ipc.invoke('mcp:import-external-server', candidate.source, candidate.id)
      if (res.success) {
        setOperationError(null)
        triggerRefresh()
        const refreshed = await ipc.invoke('mcp:discover-external-configs')
        setCandidates(Array.isArray(refreshed) ? refreshed : [])
      } else throw new Error()
    } catch {
      setOperationError(text('导入失败，请检查标识和配置。', 'Could not import. Check the ID and configuration.', '取り込みに失敗しました。ID と設定を確認してください。'))
    } finally {
      setImporting(false)
    }
  }

  if (draft) {
    return (
      <>
        {header(null)}
        <div className="stage-set-legacy">
          <div
            className="rounded-xl p-5 space-y-4"
            style={{ border: '1.5px solid var(--color-accent)', backgroundColor: 'var(--color-panel)' }}
          >
            <h3 className="text-sm font-semibold text-[var(--color-text)]">
              {draft.originalId
                ? text(`编辑 MCP 服务器：${draft.originalId}`, `Edit MCP server: ${draft.originalId}`, `MCP サーバーを編集：${draft.originalId}`)
                : text('添加外部 MCP 服务器', 'Add external MCP server', '外部 MCP サーバーを追加')}
            </h3>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label>{text('服务器标识（ID）', 'Server ID', 'サーバー ID')}</Label>
                <Input
                  aria-label={text('服务器标识（ID）', 'Server ID', 'サーバー ID')}
                  value={draft.id}
                  onChange={e => setDraft({ ...draft, id: e.target.value })}
                  placeholder="filesystem"
                  spellCheck={false}
                />
              </div>
              <div>
                <Label>{text('传输方式', 'Transport', 'トランスポート')}</Label>
                <NativeSelect
                  aria-label={text('传输方式', 'Transport', 'トランスポート')}
                  value={draft.transport}
                  onChange={e => setDraft({ ...draft, transport: e.target.value as MCPTransportType })}
                >
                  <option value="stdio">{text('stdio（本地命令）', 'stdio (local command)', 'stdio（ローカルコマンド）')}</option>
                  <option value="http">Streamable HTTP</option>
                  <option value="sse">SSE</option>
                </NativeSelect>
              </div>
            </div>

            {draft.transport === 'stdio' ? (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label>{text('启动命令', 'Command', '起動コマンド')}</Label>
                    <Input
                      aria-label={text('启动命令', 'Command', '起動コマンド')}
                      value={draft.command}
                      onChange={e => setDraft({ ...draft, command: e.target.value })}
                      placeholder="npx"
                      spellCheck={false}
                    />
                  </div>
                  <div>
                    <Label>{text('命令参数', 'Arguments', 'コマンド引数')}</Label>
                    <Input
                      aria-label={text('命令参数', 'Arguments', 'コマンド引数')}
                      disabled={draft.keepExistingArgs}
                      value={draft.argsText}
                      onChange={e => setDraft({ ...draft, argsText: e.target.value })}
                      placeholder={draft.keepExistingArgs ? '••••••' : '-y @modelcontextprotocol/server-memory'}
                      spellCheck={false}
                    />
                    {servers.some(server => server.id === draft.originalId && server.argsCount > 0) && (
                      <label className="flex gap-2 text-xs mt-2">
                        <input type="checkbox" checked={draft.keepExistingArgs}
                          onChange={e => setDraft({ ...draft, keepExistingArgs: e.target.checked })} />
                        {text('保留已保存的参数', 'Keep saved arguments', '保存済みの引数を保持')}
                      </label>
                    )}
                  </div>
                </div>
                <div>
                  <Label>{text('环境变量（可选，每行 KEY=VALUE）', 'Environment variables (optional, KEY=VALUE per line)', '環境変数（任意、1 行に KEY=VALUE を 1 件）')}</Label>
                  <textarea
                    aria-label={text('环境变量（可选，每行 KEY=VALUE）', 'Environment variables (optional, KEY=VALUE per line)', '環境変数（任意、1 行に KEY=VALUE を 1 件）')}
                    className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--color-text)]"
                    rows={3}
                    value={draft.envText}
                    onChange={e => setDraft({ ...draft, envText: e.target.value, keepExistingEnv: e.target.value.trim() === '' && draft.existingEnvCount > 0 })}
                    placeholder={draft.existingEnvCount > 0
                      ? text(`留空将保留已保存的 ${draft.existingEnvCount} 项环境变量；填写新内容将覆盖`, `Leave blank to keep ${draft.existingEnvCount} saved variables; enter new values to replace`, `空欄にすると保存済みの環境変数 ${draft.existingEnvCount} 件を保持します。入力すると置き換えます`)
                      : 'API_KEY=...'}
                    spellCheck={false}
                  />
                </div>
              </>
            ) : (
              <>
                <div>
                  <Label>{text('服务端 URL', 'Server URL', 'サーバー URL')}</Label>
                  <Input
                    aria-label={text('服务端 URL', 'Server URL', 'サーバー URL')}
                    value={draft.url}
                    onChange={e => setDraft({ ...draft, url: e.target.value })}
                    placeholder={servers.some(server => server.id === draft.originalId && server.transport !== 'stdio')
                      ? text('留空保留原地址', 'Leave blank to keep the saved URL', '空欄で保存済みの URL を保持')
                      : 'https://example.com/mcp'}
                    spellCheck={false}
                  />
                </div>
                <div>
                  <Label>{text('请求头（可选，每行 KEY=VALUE）', 'Headers (optional, KEY=VALUE per line)', 'リクエストヘッダー（任意、1 行に KEY=VALUE を 1 件）')}</Label>
                  <textarea
                    aria-label={text('请求头（可选，每行 KEY=VALUE）', 'Headers (optional, KEY=VALUE per line)', 'リクエストヘッダー（任意、1 行に KEY=VALUE を 1 件）')}
                    className="w-full rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 py-1.5 font-mono text-xs text-[var(--color-text)]"
                    rows={2}
                    value={draft.headersText}
                    onChange={e => setDraft({ ...draft, headersText: e.target.value, keepExistingHeaders: e.target.value.trim() === '' && draft.existingHeadersCount > 0 })}
                    placeholder={draft.existingHeadersCount > 0
                      ? text(`留空将保留已保存的 ${draft.existingHeadersCount} 项请求头`, `Leave blank to keep ${draft.existingHeadersCount} saved headers`, `空欄にすると保存済みのヘッダー ${draft.existingHeadersCount} 件を保持します`)
                      : 'Authorization=Bearer ...'}
                    spellCheck={false}
                  />
                </div>
              </>
            )}

            <div className="flex flex-wrap gap-5 pt-1 text-xs text-[var(--color-text-secondary)]">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draft.disabled}
                  onChange={e => setDraft({ ...draft, disabled: e.target.checked })}
                />
                <span>{text('停用此服务器', 'Disable this server', 'このサーバーを無効にする')}</span>
              </label>
            </div>

            {formError && <p role="alert" className="text-xs text-[var(--color-error-text)]">{formError}</p>}

            <div className="flex items-center gap-2 pt-1">
              <Button variant="primary" className="flex-1" onClick={() => void handleSaveServer()} disabled={saving}>
                <Save size={13} aria-hidden="true" />
                {saving ? text('保存中…', 'Saving…', '保存中…') : text('保存配置', 'Save configuration', '設定を保存')}
              </Button>
              <Button variant="text" onClick={() => leaveSettings(() => setDraft(null))} disabled={saving}>
                {text('取消', 'Cancel', 'キャンセル')}
              </Button>
            </div>
          </div>
        </div>
      </>
    )
  }

  if (history) {
    return (
      <>
        <div className="stage-mcp-snippet-bar">
          <Button variant="text" size="sm" onClick={() => setHistory(false)}>
            <ArrowLeft size={14} aria-hidden="true" />{text('返回 MCP 服务', 'Back to MCP servers', 'MCP サーバーに戻る')}
          </Button>
          <NativeSelect aria-label={text('统计范围', 'Period', '期間')} value={period} onChange={event => setPeriod(event.target.value as UsagePeriod)}>
            <option value="today">{text('今天', 'Today', '今日')}</option>
            <option value="week">{text('近 7 天', 'Last 7 days', '過去 7 日間')}</option>
            <option value="month">{text('近 30 天', 'Last 30 days', '過去 30 日間')}</option>
            <option value="all">{text('全部', 'All time', 'すべて')}</option>
          </NativeSelect>
        </div>
        <ProtocolLog period={period} refresh={refreshTick} />
      </>
    )
  }

  const headerActions = (
    <div className="stage-set-head-actions">
      <Button variant="secondary" size="sm" onClick={() => setHistory(true)}>
        <History size={14} aria-hidden="true" />{text('调用记录', 'Activity', '呼び出し履歴')}
      </Button>
      <Button variant="icon" size="sm" aria-label={text('刷新', 'Refresh', '更新')} onClick={triggerRefresh} disabled={loading}>
        <RefreshCw size={14} aria-hidden="true" />
      </Button>
    </div>
  )

  const toolCategories: ReadonlyArray<{ key: 'settings' | 'skills' | 'project'; label: readonly [string, string, string] }> = [
    { key: 'settings', label: ['全局设置、模型与提示词', 'Global settings, models & prompts', '全体設定・モデル・プロンプト'] },
    { key: 'skills', label: ['写作 Skills 联动', 'Writing skills linkage', '執筆スキルの連携'] },
    { key: 'project', label: ['作品内容与创作资料', 'Book content and writing materials', '作品の本文と資料'] },
  ]

  return (
    <>
      {header(headerActions)}

      {/* 一、书童内置 MCP Server */}
      <section className="stage-mcp-block" aria-label={text('书童内置 MCP Server', 'Pagekin built-in MCP Server', '書童の内蔵 MCP サーバー')}>
        <div className="stage-set-card stage-mcp-builtin">
          <div className="stage-mcp-builtin-head">
            <div className="stage-mcp-builtin-titlewrap">
              <span className="stage-mcp-card-mark" aria-hidden="true"><BookOpen size={15} /></span>
              <div className="stage-mcp-card-title">{text('书童内置服务', 'Pagekin local MCP server', '書童のローカル MCP サーバー')}</div>
            </div>
            <Button variant="secondary" size="sm" onClick={() => void handleTestBuiltin()} disabled={testingBuiltin || !builtinInfo}>
              <Wrench size={14} aria-hidden="true" />
              {testingBuiltin ? text('检测中…', 'Testing…', '検出中…') : text('检测内置服务', 'Test built-in server', '内蔵サーバーをテスト')}
            </Button>
          </div>

          {builtinTest && (
            <div role="status" className="stage-mcp-test-banner" data-ok={builtinTest.success || undefined}>
              {builtinTest.success
                ? text(
                    `检测通过 · ${builtinTest.toolCount ?? 0} 个工具 · ${builtinTest.resourceCount ?? 0} 项资源 · ${builtinTest.promptCount ?? 0} 个写作提示词`,
                    `Test passed · ${builtinTest.toolCount ?? 0} tools · ${builtinTest.resourceCount ?? 0} resources · ${builtinTest.promptCount ?? 0} writing skill prompts.`, `テストに成功しました。ツール ${builtinTest.toolCount ?? 0} 件、リソース ${builtinTest.resourceCount ?? 0} 件、執筆スキルのプロンプト ${builtinTest.promptCount ?? 0} 件。`,
                  )
                : (() => {
                    const reason = failureText(
                      currentInterfaceLocale(),
                      resultFailure(builtinTest),
                      { fallback: note('内置服务未能正常启动', 'Built-in server could not start', '内蔵サーバーを起動できませんでした。') },
                    )
                    return text(`检测失败 · ${reason}`, `Built-in MCP Server check failed: ${reason}`, `内蔵 MCP サーバーのテストに失敗しました：${reason}`)
                  })()}
            </div>
          )}

          {builtinInfo && (
            <>
              <div className="stage-mcp-snippets">
                <div className="stage-mcp-snippet-bar">
                  <div className="stage-mcp-tabs" role="group" aria-label={text('外部客户端配置格式', 'External client config format', '外部クライアントの設定形式')}>
                    {([
                      ['codex', 'Codex'],
                      ['claude', 'Claude'],
                      ['antigravity', 'Antigravity'],
                    ] as const).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={snippetTab === key}
                        className="stage-mcp-tab"
                        onClick={() => setSnippetTab(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => void handleCopySnippet()}>
                    {copiedTab === snippetTab ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    {copiedTab === snippetTab ? text('已复制', 'Copied', 'コピーしました') : text('复制配置', 'Copy config', '設定をコピー')}
                  </Button>
                </div>
                <pre className="stage-mcp-code" tabIndex={0}><code>{activeSnippet}</code></pre>
              </div>

              <div className="stage-mcp-caps">
                <button
                  type="button"
                  className="stage-mcp-caps-toggle"
                  aria-expanded={capabilitiesOpen}
                  onClick={() => setCapabilitiesOpen(open => !open)}
                >
                  <span>
                    {text(
                      `查看清单 · ${builtinInfo.tools.length} 个工具 · ${builtinInfo.resources.length} 项资源`,
                      `Inspect built-in capabilities (${builtinInfo.tools.length} tools · ${builtinInfo.resources.length} resources · Writing Skills exposed as MCP prompts)`, `連携項目を表示（ツール ${builtinInfo.tools.length} 件、リソース ${builtinInfo.resources.length} 件。執筆スキルは MCP プロンプトとして公開されます）`,
                    )}
                  </span>
                  <ChevronDown size={14} aria-hidden="true" className={capabilitiesOpen ? 'stage-mcp-chevron-open' : undefined} />
                </button>
                {capabilitiesOpen && (
                  <div className="stage-mcp-caps-body">
                    {toolCategories.map(cat => (
                      <div key={cat.key} className="stage-mcp-cap-group">
                        <div className="stage-mcp-cap-group-title">{text(...cat.label)}</div>
                        <ul className="stage-mcp-cap-list">
                          {builtinInfo.tools.filter(tool => tool.category === cat.key).map(tool => (
                            <li key={tool.name} className="stage-mcp-cap-item">
                              <code className="stage-mcp-tool-name">{tool.name}</code>
                              <span className="stage-mcp-cap-desc">{text(...tool.title)}</span>
                              <span className="stage-mcp-status" data-tone={tool.mode === 'write' ? 'write' : 'ready'}>
                                {tool.mode === 'write' ? text('可写', 'Write', '書き込み可') : text('只读', 'Read', '読み取り専用')}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                    <div className="stage-mcp-cap-group">
                      <div className="stage-mcp-cap-group-title">{text('资源', 'Resources', 'リソース')}</div>
                      {builtinInfo.resources.map(item => (
                        <div key={item.uri} className="stage-mcp-cap-item">
                          <code className="stage-mcp-tool-name">{item.uri}</code>
                          <span className="stage-mcp-cap-desc">{text(...item.title)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </section>

      {/* 导入本机外部 MCP 弹窗卡片 */}
      {importOpen && (
        <section className="stage-mcp-block" aria-label={text('从本机客户端导入 MCP', 'Import MCP from local clients', 'この端末のクライアントから MCP をインポート')}>
          <div className="stage-set-card stage-mcp-import">
            <div className="stage-mcp-builtin-head">
              <div>
                <div className="stage-mcp-card-title">{text('从本机 Claude / Antigravity / Codex 导入 MCP', 'Import MCP from local Claude / Antigravity / Codex', 'この端末の Claude、Antigravity、Codex から MCP をインポート')}</div>
                <p className="stage-mcp-desc">
                  {text('只导入你选中的配置，连接时才会启动服务。', 'Only selected entries are imported. Services start when you connect.', '選択した設定だけを取り込みます。接続時に起動します。')}
                </p>
              </div>
              <Button variant="text" size="sm" onClick={() => setImportOpen(false)}>{text('收起', 'Close', '閉じる')}</Button>
            </div>
            {importing ? (
              <p className="stage-mcp-desc">{text('正在扫描本机配置…', 'Scanning local configs…', 'この端末の設定を確認中…')}</p>
            ) : candidates.length === 0 ? (
              <p className="stage-mcp-desc">
                {text('未在 Claude、Antigravity 或 Codex 默认配置目录中发现可导入的 MCP 服务器。', 'No importable MCP servers were found in default Claude, Antigravity, or Codex config files.', 'Claude、Antigravity、Codex の標準設定フォルダーにインポートできる MCP サーバーがありません。')}
              </p>
            ) : (
              <ul className="stage-set-models">
                {candidates.map(candidate => (
                  <li key={`${candidate.source}:${candidate.id}`} className="stage-set-model">
                    <span className="stage-set-model-mark" aria-hidden="true"><Server size={15} /></span>
                    <div className="stage-set-model-text">
                      <div className="stage-set-model-name">
                        <span>{candidate.id}</span>
                        <span className="stage-badge">{text(candidate.sourceLabel[0], candidate.sourceLabel[1], candidate.sourceLabel[1])}</span>
                        <span className="stage-mcp-status">{candidate.transport}</span>
                      </div>
                      <p className="stage-set-model-meta">{candidate.summary}</p>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={candidate.alreadyConfigured || importing}
                      onClick={() => void handleImportCandidate(candidate)}
                    >
                      {candidate.alreadyConfigured ? text('已导入', 'Imported', 'インポート済み') : text('导入', 'Import', 'インポート')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      {/* 二、外部 MCP 服务器列表 */}
      <section className="stage-mcp-block" aria-label={text('外部 MCP 服务器', 'External MCP servers', '外部 MCP サーバー')}>
        <div className="stage-mcp-snippet-bar">
          <h2 className="stage-mcp-section-title">{text('外部 MCP 服务器', 'External MCP servers', '外部 MCP サーバー')}</h2>
          <div className="stage-set-head-actions">
            <Button variant="text" size="sm" onClick={() => void handleScanExternal()} disabled={importing}>
              <Download size={14} aria-hidden="true" />{text('从本机导入', 'Import local', 'この端末からインポート')}
            </Button>
            <Button variant="secondary" size="sm" onClick={startNewServer}>
              <Plus size={14} aria-hidden="true" />{text('添加服务器', 'Add server', 'サーバーを追加')}
            </Button>
          </div>
        </div>
        {operationError && <p role="alert" className="stage-set-error">{operationError}</p>}
        {loadError && <p role="alert" className="stage-set-error">{loadError}</p>}

        {servers.length === 0 ? (
          <p className="stage-set-card stage-mcp-desc">{text('可连接本地命令、Streamable HTTP 或 SSE 服务。', 'Connect a local command, Streamable HTTP or SSE server.', 'ローカルコマンド、Streamable HTTP、SSE に接続できます。')}</p>
        ) : (
          <ul className="stage-set-models" aria-label={text('外部 MCP 服务器列表', 'External MCP server list', '外部 MCP サーバーの一覧')}>
            {servers.map((server) => {
              const serverTools = tools.filter(tool => tool.serverId === server.id)
              const busy = busyServerId === server.id
              const expanded = expandedServerId === server.id
              const statusTone = server.disabled
                ? 'pending'
                : server.status === 'connected'
                  ? 'ready'
                  : server.status === 'error'
                    ? 'missing'
                    : server.status === 'connecting'
                      ? 'write'
                      : 'pending'
              const statusText = server.disabled
                ? text('已停用', 'Disabled', '無効')
                : server.status === 'connected'
                  ? text(`已连接 · ${server.toolCount} 工具`, `Connected · ${server.toolCount} tools`, `接続済み・ツール ${server.toolCount} 件`)
                  : server.status === 'connecting'
                    ? text('连接中…', 'Connecting…', '接続中…')
                    : server.status === 'error'
                      ? text('连接失败', 'Connection failed', '接続失敗')
                      : text('未连接', 'Disconnected', '未接続')
              const summary = server.transport !== 'stdio'
                ? (server.urlOrigin ?? '')
                : server.command

              return (
                <li key={server.id} className="stage-mcp-server-wrap">
                  <div className="stage-set-model" data-default={server.status === 'connected' || undefined}>
                    <span className="stage-set-model-mark" aria-hidden="true"><Server size={16} /></span>
                    <div className="stage-set-model-text">
                      <div className="stage-set-model-name">
                        <span>{server.id}</span>
                        <span className="stage-mcp-status" data-tone={statusTone}>{statusText}</span>
                      </div>
                      <p className="stage-set-model-meta">
                        {server.transport.toUpperCase()} · {summary}
                      </p>
                    </div>
                    {!server.disabled && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleConnectToggle(server)}
                      >
                        {server.status === 'connected'
                          ? <><Unplug size={13} aria-hidden="true" />{text('断开', 'Disconnect', '切断')}</>
                          : <><Plug size={13} aria-hidden="true" />{text('连接', 'Connect', '接続')}</>}
                      </Button>
                    )}
                    {serverTools.length > 0 && (
                      <Button
                        variant="text"
                        size="sm"
                        onClick={() => setExpandedServerId(expanded ? null : server.id)}
                      >
                        {expanded ? text('收起工具', 'Hide tools', 'ツールを閉じる') : text('查看工具', 'Tools', 'ツールを表示')}
                      </Button>
                    )}
                    <Button variant="text" size="sm" onClick={() => startEditServer(server)}>
                      {text('编辑', 'Edit', '編集')}
                    </Button>
                    <Menu
                      label={text(`「${server.id}」更多操作`, `More for “${server.id}”`, `「${server.id}」のその他の操作`)}
                      icon={<MoreHorizontal size={16} aria-hidden="true" />}
                      align="end"
                      groups={[
                        {
                          id: 'danger',
                          tone: 'danger' as const,
                          items: [{
                            id: 'delete',
                            label: text('删除服务器…', 'Delete server…', 'サーバーを削除…'),
                            onSelect: () => setDeleting(server),
                          }],
                        },
                      ]}
                    />
                  </div>
                  {expanded && serverTools.length > 0 && (
                    <div className="stage-mcp-tool-drawer">
                      <ul className="stage-mcp-cap-list">
                        {serverTools.map(tool => (
                          <McpTool key={tool.name} tool={tool} />
                        ))}
                      </ul>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <DangerConfirm
        open={deleting !== null}
        onOpenChange={open => { if (!open) setDeleting(null) }}
        title={text(`删除 MCP 服务器「${deleting?.id ?? ''}」？`, `Delete MCP server “${deleting?.id ?? ''}”?`, `MCP サーバー「${deleting?.id ?? ''}」を削除しますか？`)}
        consequence={text('该服务器的配置将从 mcp_config.json 移除并立即断开连接。', 'Its entry will be removed from mcp_config.json and disconnected immediately.', 'mcp_config.json から設定を削除し、直ちに切断します。')}
        recoverability={text('删除后无法恢复，需要时可重新添加或从本机导入。', 'This cannot be undone. Add or import it again if needed.', '必要になったら再度追加するか、この端末からインポートしてください。')}
        cancelLabel={text('取消', 'Cancel', 'キャンセル')}
        confirmLabel={text('删除服务器', 'Delete server', 'サーバーを削除')}
        onConfirm={() => { if (deleting) void handleDeleteServer(deleting) }}
      />
    </>
  )
}
