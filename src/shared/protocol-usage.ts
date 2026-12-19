export type UsageSource = 'mcp-server' | 'mcp-client'
export type UsageOutcome = 'success' | 'failure' | 'cancelled'
export type UsagePeriod = 'today' | 'week' | 'month' | 'all'

export interface UsageQuery {
  period: UsagePeriod
  source?: UsageSource
  beforeId?: number
}

export interface UsageEntry {
  id: number
  finishedAt: number
  source: UsageSource
  operation: string
  outcome: UsageOutcome
  durationMs: number
}

export interface UsageTotals {
  success: number
  failure: number
  cancelled: number
}

export interface UsageReport {
  totals: Record<UsageSource, UsageTotals>
  entries: UsageEntry[]
  hasMore: boolean
}
