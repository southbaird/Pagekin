import { useState } from 'react'
import { ipc } from '../../../services/ipc-client'
import type { MCPToolDescription } from '../../../shared/ipc-channels'
import { useLocaleStore } from '../../../stores/locale-store'
import { Button } from '../../ui/Button'

/** A tool call always requires an explicit click. Never forward the open manuscript. */
export default function McpTool({ tool }: { tool: MCPToolDescription }) {
  const text = useLocaleStore(s => s.text)
  const [args, setArgs] = useState('{}')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; output: string } | null>(null)
  const call = async () => {
    let input: unknown
    try {
      input = JSON.parse(args)
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error()
    } catch {
      setResult({ ok: false, output: text('参数需要是 JSON 对象。', 'Enter a JSON object.', 'JSON オブジェクトを入力してください。') })
      return
    }
    setBusy(true)
    setResult(null)
    try {
      const response = await ipc.invoke('mcp:call-tool', tool.serverId, tool.name, input as Record<string, unknown>)
      if (!response.success) throw new Error()
      setResult({ ok: true, output: response.content || text('调用完成', 'Done', '完了') })
    } catch {
      setResult({ ok: false, output: text('调用失败，请检查参数和连接。', 'Call failed. Check the arguments and connection.', '呼び出しに失敗しました。引数と接続を確認してください。') })
    } finally {
      setBusy(false)
    }
  }

  return (
    <li>
      <details className="stage-mcp-tool">
        <summary>
          <code className="stage-mcp-tool-name">{tool.name}</code>
          <span className="stage-mcp-cap-desc">{tool.description}</span>
        </summary>
        <pre className="stage-mcp-code">{JSON.stringify(tool.inputSchema, null, 2)}</pre>
        <textarea className="stage-mcp-code" value={args} spellCheck={false} rows={3}
          aria-label={text('工具参数', 'Tool arguments', 'ツール引数')}
          onChange={event => setArgs(event.target.value)} disabled={busy} />
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void call()}>
          {busy ? text('调用中…', 'Calling…', '実行中…') : text('调用工具', 'Call tool', 'ツールを実行')}
        </Button>
        {result && <pre role={result.ok ? 'status' : 'alert'} className="stage-mcp-code">{result.output}</pre>}
      </details>
    </li>
  )
}
