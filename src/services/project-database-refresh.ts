import { globalEventBus } from '../shared/event-bus'
import type { AllInvokeChannels, NovelConfig, ProjectData, ProjectSessionContext } from '../shared/ipc-channels'
import { parseResourceUri } from '../shared/project-paths'
import { projectSessionContextFromProject, sameProjectPathKey, sameProjectSessionContext } from '../shared/project-session-context'
import { useEditorStore, type EditorTab } from '../stores/editor-store'
import { useProjectStore } from '../stores/project-store'
import { ipc } from './ipc-client'
import { readCoreContent } from './resource-protocol'
import { configFieldsFromCore } from './workflows/import-suggestions'

const CHECK_INTERVAL_MS = 1000
type Core = AllInvokeChannels['db:project-core-get']['return']
type DataVersion = NonNullable<AllInvokeChannels['db:project-data-version']['return']>

function publishProjectCore(project: ProjectData, core: NonNullable<Core>, session: ProjectSessionContext): void {
  if (core.projectName !== undefined && core.projectName !== project.name) {
    useProjectStore.setState({ currentProject: { ...project, name: core.projectName } })
  }
  const saved = {
    ...configFieldsFromCore(core),
    writingLanguage: core.writingLanguage,
    creativeStrategy: core.creativeStrategy,
    narrativeThreadDormantChapterThreshold: core.narrativeThreadDormantChapterThreshold,
    referenceWorks: core.referenceWorks,
  }
  const incoming: Partial<NovelConfig> = Object.fromEntries(
    Object.entries(saved).filter(([, value]) => value !== undefined),
  )
  if ((Object.keys(incoming) as (keyof NovelConfig)[]).some(
    key => JSON.stringify(project.novelConfig[key]) !== JSON.stringify(incoming[key]),
  )) {
    useProjectStore.getState().publishSavedNovelConfig(incoming, session, 'unsaved-edits')
  }
}

async function readOpenTabContent(tab: EditorTab, core: Promise<Core>, session: ProjectSessionContext): Promise<string | undefined> {
  if (!tab.filePath) return
  const resource = parseResourceUri(tab.filePath)
  if (tab.type === 'chapter' && resource?.kind === 'draft') {
    const draft = await ipc.invokeWithProjectSession(session, 'db:draft-get-full', resource.id, session.projectPath)
    return draft?.content
  }
  if (tab.type === 'arch-file' && resource?.kind === 'core') {
    return resource.key === 'characters'
      ? readCoreContent(tab.filePath, session)
      : (await core)?.[resource.key]
  }
}

async function refreshExternalChanges(session: ProjectSessionContext, isCurrent: () => boolean): Promise<boolean> {
  const project = useProjectStore.getState().currentProject
  if (!project) return false
  const openTabs = useEditorStore.getState().tabs.filter(tab => (
    !tab.dirty && !tab.planningRecovery && sameProjectPathKey(tab.projectKey, session.projectPath)
    && (!tab.projectSessionLease || tab.projectSessionLease === session.leaseId)
  ))
  const coreRequest = ipc.invokeWithProjectSession(session, 'db:project-core-get', session.projectPath)
  const [core, contents] = await Promise.all([
    coreRequest,
    Promise.all(openTabs.map(async tab => [tab, await readOpenTabContent(tab, coreRequest, session)] as const)),
  ])
  if (!isCurrent() || useProjectStore.getState().currentProject !== project) return false

  if (core) publishProjectCore(project, core, session)
  const contentByTab = new Map(contents)
  const editor = useEditorStore.getState()
  let changed = false
  const tabs = editor.tabs.map(tab => {
    // A replaced tab may have been edited or saved while the database read was pending.
    const content = contentByTab.get(tab)
    if (content === undefined || content === tab.content) return tab
    changed = true
    return { ...tab, content, savedContent: content, contentRevision: (tab.contentRevision ?? 0) + 1 }
  })
  if (changed) useEditorStore.setState({ tabs })

  globalEventBus.emit('REFRESH_RESOURCE', {
    projectPath: session.projectPath,
    projectSession: session,
    resources: ['architecture', 'blueprints', 'characterCards', 'drafts'],
  })
  return true
}

export function watchProjectDatabase(): () => void {
  let observedSession: ProjectSessionContext | null = null
  let observedVersion: DataVersion | undefined
  let checking = false
  let stopped = false

  const check = async () => {
    const { currentProject, loading } = useProjectStore.getState()
    const session = projectSessionContextFromProject(currentProject)
    if (stopped || checking || loading || !session) return
    if (!sameProjectSessionContext(session, observedSession)) {
      observedSession = session
      observedVersion = undefined
    }
    const isCurrent = () => {
      const current = useProjectStore.getState()
      return !stopped && !current.loading && sameProjectSessionContext(session, projectSessionContextFromProject(current.currentProject))
    }
    checking = true
    try {
      const version = await ipc.invokeWithProjectSession(session, 'db:project-data-version', session.projectPath)
      if (!version || !isCurrent()) return
      if (observedVersion?.connectionId === version.connectionId && observedVersion.version === version.version) return
      if ((observedVersion || version.changedSinceOpen) && !await refreshExternalChanges(session, isCurrent)) return
      observedVersion = version
    } catch {
      // On a transient read failure, keep the last successful version and retry on the next check.
    } finally {
      checking = false
    }
  }
  const onCheck = () => { void check() }
  const timer = window.setInterval(onCheck, CHECK_INTERVAL_MS)
  window.addEventListener('focus', onCheck)
  onCheck()
  return () => {
    stopped = true
    window.clearInterval(timer)
    window.removeEventListener('focus', onCheck)
  }
}
