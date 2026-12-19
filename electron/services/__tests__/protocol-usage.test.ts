import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { listTemporaryDirectory } from '../../../test/helpers/temporary-directory'
import { readProtocolUsage, startProtocolCall } from '../protocol-usage'

let root: string
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pagekin-usage-')) })
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('protocol usage reports', () => {
  it('returns an empty initial report without creating a database', () => {
    const report = readProtocolUsage(root, { period: 'all' })
    expect(report.entries).toEqual([])
    expect(report.totals['mcp-client']).toEqual({ success: 0, failure: 0, cancelled: 0 })
    expect(listTemporaryDirectory(root)).toEqual([])
  })

  it('uses local calendar days for every range and excludes future calls', () => {
    const day = (d: number, hour = 0) => new Date(2026, 11, d, hour).getTime()
    const clock = vi.spyOn(Date, 'now')
    for (const date of [1, 2, 24, 25, 30, 31, 32]) {
      clock.mockReturnValue(day(date))
      startProtocolCall('mcp-client', 'tools/call', () => root)('success')
    }
    const now = day(31, 12)
    const total = (period: 'today' | 'week' | 'month' | 'all') =>
      readProtocolUsage(root, { period }, now).totals['mcp-client'].success
    expect([total('today'), total('week'), total('month'), total('all')]).toEqual([1, 3, 5, 6])
  })

  it('keeps filtered pages stable across writes while totals cover both directions', () => {
    for (let i = 0; i < 26; i++) startProtocolCall('mcp-server', 'pagekin_list_projects', () => root)('success')
    startProtocolCall('mcp-client', 'tools/call', () => root)('failure')
    startProtocolCall('mcp-client', 'tools/call', () => root)('cancelled')
    const query = { period: 'all', source: 'mcp-server' } as const
    const first = readProtocolUsage(root, query)
    expect(first.totals).toEqual({ 'mcp-server': { success: 26, failure: 0, cancelled: 0 }, 'mcp-client': { success: 0, failure: 1, cancelled: 1 } })
    expect(first.hasMore).toBe(true)
    expect(first.entries).toHaveLength(25)
    expect(first.entries[0]).toMatchObject({ source: 'mcp-server', outcome: 'success' })
    startProtocolCall('mcp-server', 'resources/read', () => root)('success')
    const next = readProtocolUsage(root, { ...query, beforeId: first.entries.at(-1)!.id })
    expect(next.hasMore).toBe(false)
    expect(next.entries.map(row => row.id)).toEqual([1])
    expect(readProtocolUsage(root, { period: 'all', source: 'mcp-client' }).entries).toHaveLength(2)
  })
})
