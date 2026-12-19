import { useEffect, useState } from 'react'
import { ipc } from '../../../services/ipc-client'
import { PAGEKIN_BUILTIN_MCP_TOOLS } from '../../../shared/mcp-config'
import type { UsageEntry, UsagePeriod, UsageSource, UsageReport } from '../../../shared/protocol-usage'
import { useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'
import { NativeSelect } from '../../ui/NativeSelect'

export default function ProtocolLog({ period, refresh }: { period: UsagePeriod; refresh: number }) {
  const text = useLocaleStore(s => s.text)
  const locale = useLocaleStore(s => s.interfaceLocale)
  const [source, setSource] = useState<UsageSource | 'all'>('all')
  const filterKey = [period, source, refresh].join('/')
  const [cursor, setCursor] = useState<{ filter: string; pages: number[] } | null>(null)
  const pages = cursor?.filter === filterKey ? cursor.pages : []
  const beforeId = pages.at(-1)
  const queryKey = [period, source, beforeId, refresh].join('/')
  const [loaded, setLoaded] = useState<{ key: string; data: UsageReport | null } | null>(null)
  const result = loaded?.key === queryKey ? loaded : null

  useEffect(() => {
    let active = true
    let lastRequest = 0
    const read = async () => {
      const request = ++lastRequest
      try {
        const data = await ipc.invoke('usage:report', { period, source: source === 'all' ? undefined : source, beforeId })
        if (active && request === lastRequest) setLoaded({ key: queryKey, data })
      } catch {
        if (active && request === lastRequest) setLoaded({ key: queryKey, data: null })
      }
    }
    void read()
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible' && !beforeId) void read() }, 10000)
    window.addEventListener('focus', read)
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('focus', read) }
  }, [period, source, beforeId, queryKey])

  const operation = (entry: UsageEntry) => {
    const tool = entry.source === 'mcp-server' && PAGEKIN_BUILTIN_MCP_TOOLS.find(item => item.name === entry.operation)
    if (tool) return text(...tool.title)
    if (entry.operation === 'resources/read') return text('读取资源', 'Read resource', 'リソースを取得')
    if (entry.operation === 'prompts/get') return text('读取提示词', 'Get prompt', 'プロンプトを取得')
    if (entry.operation === 'tools/call') return text('调用工具', 'Call tool', 'ツールを呼び出し')
    return entry.operation
  }
  const labels = { success: text('成功', 'Succeeded', '成功'), failure: text('失败', 'Failed', '失敗'), cancelled: text('已取消', 'Cancelled', 'キャンセル') }
  const data = result?.data

  return <div className="stage-usage">
    <p className="usage-note">{text('本机日志仅保存调用时间、来源、操作名称、结果和耗时。', 'The local log stores the time, source, operation name, result and duration of each call.', 'この端末の履歴には日時、呼び出し元、操作名、結果、所要時間のみを保存します。')}</p>
    {!result ? <p role="status">{text('正在读取使用记录…', 'Loading activity…', '履歴を読み込み中…')}</p>
      : !data ? <p role="alert">{text('无法读取使用记录，请刷新重试。', 'Could not read activity. Refresh to retry.', '履歴を読み込めません。一覧を更新してください。')}</p>
      : <>
        <div className="stage-usage-totals">
          {(['mcp-server', 'mcp-client'] as const).map(name => {
            const totals = data.totals[name]
            return <section key={name} className="usage-card">
              <h2>{name === 'mcp-server' ? text('内置服务', 'Built-in server', '内蔵サーバー') : text('外部服务', 'External servers', '外部サーバー')}</h2><strong>{(totals.success + totals.failure + totals.cancelled).toLocaleString(locale)}</strong>
              <dl>{(['success', 'failure', 'cancelled'] as const).map(state => <div key={state}><dt>{labels[state]}</dt><dd>{totals[state].toLocaleString(locale)}</dd></div>)}</dl>
            </section>
          })}
        </div>
        <div className="stage-usage-controls">
          <h2>{text('调用日志', 'Call log', '呼び出し履歴')}</h2>
          <NativeSelect aria-label={text('按来源筛选', 'Filter log by source', '呼び出し元')} value={source} onChange={event => { setSource(event.target.value as UsageSource | 'all'); setCursor(null) }}>
            <option value="all">{text('全部来源', 'All sources', 'すべて')}</option>
            <option value="mcp-server">{text('内置服务', 'Built-in server', '内蔵サーバー')}</option>
            <option value="mcp-client">{text('外部服务', 'External servers', '外部サーバー')}</option>
          </NativeSelect>
        </div>
        {data.entries.length ? <div className="stage-usage-scroll"><table>
          <thead><tr>{[text('时间', 'Time', '日時'), text('来源', 'Source', '呼び出し元'), text('操作', 'Operation', '操作'), text('结果', 'Result', '結果'), text('耗时', 'Duration', '所要時間')].map(title => <th scope="col" key={title}>{title}</th>)}</tr></thead>
          <tbody>{data.entries.map(entry => <tr key={entry.id}>
            <td><time dateTime={new Date(entry.finishedAt).toISOString()}>{new Date(entry.finishedAt).toLocaleString(locale)}</time></td>
            <td>{entry.source === 'mcp-server' ? text('MCP 服务端', 'MCP server', 'MCP サーバー') : text('MCP 客户端', 'MCP client', 'MCP クライアント')}</td>
            <td>{operation(entry)}</td><td data-outcome={entry.outcome}>{labels[entry.outcome]}</td><td>{entry.durationMs.toLocaleString(locale)} ms</td>
          </tr>)}</tbody>
        </table></div> : <p>{text('这个范围内还没有调用记录。', 'No calls in this range yet.', 'この期間の呼び出しはありません。')}</p>}
        {(beforeId || data.hasMore) && <div className="stage-usage-pages">
          <Button variant="secondary" size="sm" disabled={!pages.length} onClick={() => setCursor({ filter: filterKey, pages: pages.slice(0, -1) })}>{text('上一页', 'Previous', '前へ')}</Button>
          <Button variant="secondary" size="sm" disabled={!data.hasMore} onClick={() => setCursor({ filter: filterKey, pages: [...pages, data.entries[data.entries.length - 1].id] })}>{text('下一页', 'Next', '次へ')}</Button>
        </div>}
      </>}
  </div>
}
