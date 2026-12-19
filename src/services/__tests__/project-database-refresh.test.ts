import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { globalEventBus } from '../../shared/event-bus'
import type { ProjectData, ProjectSessionContext } from '../../shared/ipc-channels'
import { useEditorStore, type EditorTab } from '../../stores/editor-store'
import { useProjectStore } from '../../stores/project-store'
import { watchProjectDatabase } from '../project-database-refresh'

const session: ProjectSessionContext = { projectId: 'book', leaseId: 'lease-1', projectPath: 'C:/books/live' }
const project = {
  id: session.projectId,
  sessionLease: session.leaseId,
  path: session.projectPath,
  name: 'Book',
  novelConfig: { genre: 'Old genre', worldSetting: 'Old setting' },
} as ProjectData

const cleanDraft: EditorTab = {
  id: 'draft-1', type: 'chapter', name: 'Chapter 1',
  projectKey: session.projectPath, projectSessionLease: session.leaseId,
  filePath: 'ai-novel://draft/1', draftId: 1,
  content: 'Original', savedContent: 'Original', contentRevision: 3,
}
const dirtyDraft: EditorTab = {
  ...cleanDraft, id: 'draft-2', filePath: 'ai-novel://draft/2', draftId: 2, content: 'Unsaved', dirty: true,
}

const invoke = vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>()
let version: number
let dispose: (() => void) | undefined
let offRefresh: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    setInterval,
    clearInterval,
    aiNovelAPI: { invoke },
  }))
  useProjectStore.setState({ currentProject: project, loading: false })
  useEditorStore.setState({ tabs: [cleanDraft, dirtyDraft], activeTabId: cleanDraft.id, draftLedgers: {} })
  version = 1
  invoke.mockReset()
  invoke.mockImplementation(async channel => {
    if (channel === 'db:project-data-version') return { connectionId: 1, version, changedSinceOpen: version > 1 }
    if (channel === 'db:project-core-get') return { projectName: project.name, genre: 'New genre', worldSetting: 'New setting' }
    if (channel === 'db:draft-get-full') return { content: 'Saved via MCP' }
    throw new Error(`Unstubbed channel ${channel}`)
  })
})

afterEach(() => {
  dispose?.()
  offRefresh?.()
  useEditorStore.getState().clearTabs()
  useProjectStore.setState({ currentProject: null })
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('project database refresh', () => {
  it('refreshes changed data in place, preserves unsaved edits, and stays idle between commits', async () => {
    const refresh = vi.fn()
    offRefresh = globalEventBus.on('REFRESH_RESOURCE', refresh)
    useProjectStore.getState().updateNovelConfig({ worldSetting: 'Unsaved setting' }, session)
    dispose = watchProjectDatabase()
    await vi.advanceTimersByTimeAsync(1000)
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual(['db:project-data-version', 'db:project-data-version'])
    expect(refresh).not.toHaveBeenCalled()

    version = 2
    await vi.advanceTimersByTimeAsync(1000)
    expect(useEditorStore.getState().tabs).toEqual([
      { ...cleanDraft, content: 'Saved via MCP', savedContent: 'Saved via MCP', contentRevision: 4 },
      dirtyDraft,
    ])
    expect(useEditorStore.getState().activeTabId).toBe(cleanDraft.id)
    expect(invoke.mock.calls.filter(([channel]) => channel === 'db:draft-get-full')).toEqual([
      ['db:draft-get-full', 1, session.projectPath, session],
    ])
    expect(useProjectStore.getState().currentProject?.novelConfig).toMatchObject({
      genre: 'New genre', worldSetting: 'Unsaved setting',
    })
    expect(refresh).toHaveBeenCalledExactlyOnceWith({
      projectPath: session.projectPath, projectSession: session, resources: ['architecture', 'blueprints', 'characterCards', 'drafts'],
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('sees a commit before the first check without replacing edits made during the read', async () => {
    let resolveDraft!: (value: unknown) => void
    const bodyRead = new Promise(resolve => { resolveDraft = resolve })
    const read = invoke.getMockImplementation()!
    invoke.mockImplementation((channel, ...args) => channel === 'db:draft-get-full' ? bodyRead : read(channel, ...args))
    const refresh = vi.fn()
    offRefresh = globalEventBus.on('REFRESH_RESOURCE', refresh)
    version = 2
    dispose = watchProjectDatabase()
    await vi.advanceTimersByTimeAsync(0)
    expect(invoke).toHaveBeenCalledWith('db:draft-get-full', 1, session.projectPath, session)
    useEditorStore.getState().updateTabContent(cleanDraft.id, 'Typed during refresh')

    resolveDraft({ content: 'Saved via MCP' })
    await vi.advanceTimersByTimeAsync(0)
    expect(useEditorStore.getState().tabs[0]).toMatchObject({ content: 'Typed during refresh', savedContent: 'Original', dirty: true })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('drops a pending refresh when the same book has been reopened with another lease', async () => {
    let resolveDraft!: (value: unknown) => void
    const bodyRead = new Promise(resolve => { resolveDraft = resolve })
    const read = invoke.getMockImplementation()!
    invoke.mockImplementation((channel, ...args) => channel === 'db:draft-get-full' ? bodyRead : read(channel, ...args))
    const refresh = vi.fn()
    offRefresh = globalEventBus.on('REFRESH_RESOURCE', refresh)
    version = 2
    dispose = watchProjectDatabase()
    await vi.advanceTimersByTimeAsync(0)

    const reopened = { ...project, sessionLease: 'lease-2' }
    useProjectStore.setState({ currentProject: reopened })
    resolveDraft({ content: 'From the previous lease' })
    await vi.advanceTimersByTimeAsync(0)
    expect(useProjectStore.getState().currentProject).toBe(reopened)
    expect(useEditorStore.getState().tabs[0]).toBe(cleanDraft)
    expect(refresh).not.toHaveBeenCalled()
  })
})
