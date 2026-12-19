import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type BetterSqlite3 from 'better-sqlite3'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { version as appVersion } from '../../package.json'
import type { AppPromptTemplate, GlobalConfig, ModelProfile } from '../../src/shared/ipc-channels'
import { getBuiltinWritingSkills } from '../../src/shared/builtin-writing-skills'
import {
  inspectWritingSkillMarkdown,
  MAX_WRITING_SKILL_BYTES,
  WRITING_SKILL_NAME_PATTERN,
  WRITING_SKILL_STAGES,
  type WritingSkillStage,
} from '../../src/shared/writing-skills'
import { isModelStage, parseStageModelIds, availableGenerationModelId, assignStageModel } from '../../src/shared/model-stage-routing'
import { CANONICAL_PROJECT_DATABASE, CANONICAL_PROJECT_DIRECTORY, parseCanonicalProjectManifest } from '../../src/shared/project-format'
import { resolveWritingLanguage, type WritingLanguage } from '../../src/shared/writing-language'
import { CREATIVE_STRATEGIES, type CreativeStrategy } from '../../src/shared/reasoning-types'
import { normalizeCharacterRole } from '../../src/shared/character-role'
import { resolveNarrativeThreadDormantThreshold } from '../../src/shared/narrative-thread'
import { countDraftUnits } from '../../src/shared/draft-units'
import { isReceiptedDraftStatus } from '../../src/shared/draft-status'
import { resolveCommittedDataRoot } from '../services/global-data-migration'
import { modelProtocolTraits } from '../../src/shared/model-protocols'
import { embeddingBaseUrlFor } from '../llm/openai-responses-provider'
import { normalizeModelProfiles } from '../utils/model-profiles'
import { hasRequiredApiKey } from '../../src/shared/provider-presets'
import type { EmbeddingModel } from '../../src/shared/embedding-options'
import { resolveRerankConfig } from '../../src/shared/rerank-config'
import { readInstalledSkillFile, readInstalledWritingSkillBundle } from '../services/writing-skill-package'
import { BlueprintRepository } from '../repositories/blueprint-repository'
import { DraftRepository } from '../repositories/draft-repository'
import { NarrativeThreadRepository } from '../repositories/narrative-thread-repository'
import { PlotTreeRepository } from '../repositories/plot-tree-repository'
import { ensureCharacterRosterSchema } from '../repositories/character-roster-schema'
import {
  commitCharacterIdentities,
  refreshCharacterIdentityProjection,
  type CharacterIdentityChange,
} from '../repositories/character-roster-repository'
import { hasCharacterIdentitySchema } from '../repositories/character-repository'
import { acquireModelConfigLock } from '../utils/model-config-lock'
import { apiModelSchema, configureApiModel, isWritingApiModel } from './api-model-settings'
import { retryWhileWindowsFileBusy } from '../utils/windows-file-busy-retry'
import { PAGEKIN_BUILTIN_MCP_TOOLS } from '../../src/shared/mcp-config'
import { startProtocolCall } from '../services/protocol-usage'

const require = createRequire(import.meta.url)

function loadBetterSqlite3(): typeof BetterSqlite3 {
  return require('better-sqlite3') as typeof BetterSqlite3
}

export interface PagekinMCPCoreOptions {
  dataRoot: string
  openDatabase?: (dbPath: string, options: { readonly?: boolean; fileMustExist?: boolean }) => BetterSqlite3.Database
}

export interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method: string
  params?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: {
    code: number
    message: string
    data?: unknown
  }
}

interface RecentProjectEntry {
  id: string
  name: string
  path: string
  updatedAt?: string
}

interface SkillRecord {
  skillId: string
  name: string
  displayName: string
  description: string
  source: 'builtin' | 'user'
  version?: string
  language: string
  suggestedStage: WritingSkillStage
  compatible: boolean
  reasons: string[]
  utf8Bytes: number
  content: string
  localizedContent?: Partial<Record<WritingLanguage, string>>
}

const DEFAULT_CONFIG: GlobalConfig = {
  theme: 'dark',
  defaultModelId: null,
  autoOpenNextChapterAfterFinalize: false,
  editorFontSize: 16,
  editorFontFamily: 'Noto Serif SC',
  autoSaveInterval: 30,
  proxy: {
    enabled: false,
    type: 'http',
    host: '',
    port: 7890,
  },
}

const PROMPT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const SKILL_ID_PATTERN = /^(?:builtin|user|project):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isContainedPath(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return !(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T
  } catch {
    return fallback
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    retryWhileWindowsFileBusy(() => fs.renameSync(tmpPath, filePath))
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // 清理失败时不掩盖原错误。
      }
    }
  }
}

function redactModel(model: ModelProfile, config: GlobalConfig) {
  const endpoint = URL.parse(model.baseUrl)
  const baseUrl = !endpoint ? '' : endpoint.search || endpoint.hash || endpoint.username || endpoint.password
    ? endpoint.origin + endpoint.pathname : model.baseUrl
  const stageAssignments = Object.entries(parseStageModelIds(config.stageModelIds))
    .filter(([, assignedId]) => assignedId === model.id)
    .map(([stage]) => stage)
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
    protocol: model.protocol,
    modelName: model.modelName,
    baseUrl,
    hasApiKey: Boolean(model.apiKey?.trim()),
    temperature: model.temperature,
    maxTokens: model.maxTokens,
    purposes: model.purposes,
    capabilities: model.capabilities,
    reasoningOverride: model.reasoningOverride,
    isDefaultGeneration: config.defaultModelId === model.id,
    isDefaultEmbedding: (config.defaultEmbeddingModelId ?? null) === model.id,
    isDefaultRerank: (config.defaultRerankModelId ?? null) === model.id,
    assignedStages: stageAssignments,
  }
}

function promptFilename(key: string, writingLanguage: WritingLanguage): string {
  return `${key}.${writingLanguage}.json`
}

function parseProjectCoreRow(row: Record<string, unknown>) {
  return {
    projectName: String(row.project_name ?? ''),
    genre: String(row.genre ?? ''),
    subGenre: String(row.sub_genre ?? ''),
    targetAudience: String(row.target_audience ?? ''),
    totalChapters: Number(row.total_chapters ?? 0),
    wordsPerChapter: Number(row.words_per_chapter ?? 0),
    writingLanguage: resolveWritingLanguage(row.writing_language),
    creativeStrategy: CREATIVE_STRATEGIES.includes(row.creative_strategy as CreativeStrategy)
      ? row.creative_strategy as CreativeStrategy
      : 'auto',
    narrativeThreadDormantChapterThreshold: resolveNarrativeThreadDormantThreshold(
      row.narrative_thread_dormant_threshold,
    ),
    plotStructure: String(row.plot_structure ?? ''),
    narrativePov: String(row.narrative_pov ?? ''),
    writingStyle: String(row.writing_style ?? ''),
    referenceWorks: String(row.reference_works ?? ''),
    globalGuidance: String(row.global_guidance ?? ''),
    goldenFinger: String(row.golden_finger ?? ''),
    coreOutline: String(row.core_outline ?? ''),
    worldSetting: String(row.world_setting ?? ''),
    protagonistProfile: String(row.protagonist_profile ?? ''),
    premise: String(row.premise ?? ''),
    worldbuilding: String(row.worldbuilding ?? ''),
    charactersArch: String(row.characters_arch ?? ''),
    synopsis: String(row.synopsis ?? ''),
    characterStates: String(row.character_states ?? ''),
  }
}

const PROJECT_CORE_MUTABLE_COLUMNS: Readonly<Record<string, string>> = {
  projectName: 'project_name',
  genre: 'genre',
  subGenre: 'sub_genre',
  targetAudience: 'target_audience',
  totalChapters: 'total_chapters',
  wordsPerChapter: 'words_per_chapter',
  writingLanguage: 'writing_language',
  creativeStrategy: 'creative_strategy',
  narrativeThreadDormantChapterThreshold: 'narrative_thread_dormant_threshold',
  plotStructure: 'plot_structure',
  narrativePov: 'narrative_pov',
  writingStyle: 'writing_style',
  referenceWorks: 'reference_works',
  globalGuidance: 'global_guidance',
  goldenFinger: 'golden_finger',
  coreOutline: 'core_outline',
  worldSetting: 'world_setting',
  protagonistProfile: 'protagonist_profile',
  premise: 'premise',
  worldbuilding: 'worldbuilding',
  synopsis: 'synopsis',
  characterStates: 'character_states',
}

function summarizeSkill(skill: SkillRecord) {
  return {
    skillId: skill.skillId,
    name: skill.name,
    displayName: skill.displayName,
    description: skill.description,
    source: skill.source,
    version: skill.version,
    language: skill.language,
    suggestedStage: skill.suggestedStage,
    compatible: skill.compatible,
    reasons: skill.reasons,
    utf8Bytes: skill.utf8Bytes,
  }
}

function textResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
      },
    ],
    ...(isError ? { isError: true } : {}),
  }
}

/**
 * 书童（Pagekin）内置 MCP Server 协议与业务内核。
 *
 * 直接操作 Pagekin 的受管全局数据目录（config/models/prompts/skills/recent-projects）
 * 与作品 SQLite 数据库及已有的知识库索引。
 */
export class PagekinMCPServerCore {
  private readonly dataRoot: string
  private readonly openDatabase: (dbPath: string, options: { readonly?: boolean; fileMustExist?: boolean }) => BetterSqlite3.Database

  constructor(options: PagekinMCPCoreOptions) {
    this.dataRoot = resolveCommittedDataRoot(options.dataRoot)
    this.openDatabase = options.openDatabase ?? ((dbPath, opts) => {
      const Database = loadBetterSqlite3()
      return new Database(dbPath, opts)
    })
  }

  private get configPath() { return path.join(this.dataRoot, 'config.json') }
  private get modelsPath() { return path.join(this.dataRoot, 'models.json') }
  private get recentProjectsPath() { return path.join(this.dataRoot, 'recent-projects.json') }
  private get promptsDir() { return path.join(this.dataRoot, 'prompts') }
  private get skillsDir() { return path.join(this.dataRoot, 'skills') }

  private loadConfig(): GlobalConfig {
    if (!fs.existsSync(this.configPath)) return { ...DEFAULT_CONFIG }
    const raw = readJsonSafe<unknown>(this.configPath, null)
    if (!isRecord(raw)) throw new Error('Cannot read the existing settings file.')
    return { ...DEFAULT_CONFIG, ...raw }
  }

  private loadModels(): ModelProfile[] {
    const raw = readJsonSafe<unknown>(this.modelsPath, [])
    return Array.isArray(raw) ? normalizeModelProfiles(raw) : []
  }

  private saveApiModel(args: Record<string, unknown>) {
    const release = acquireModelConfigLock(this.modelsPath)
    try {
      let stored: unknown = []
      try {
        stored = JSON.parse(fs.readFileSync(this.modelsPath, 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Cannot read the existing models file.')
      }
      if (!Array.isArray(stored) || !stored.every(m => isRecord(m) && typeof m.id === 'string')) throw new Error('Invalid models file.')
      const models: ModelProfile[] = stored
      const model = configureApiModel(models, args)
      const index = models.findIndex(m => m.id === model.id)
      if (index < 0) models.push(model)
      else models[index] = model
      writeJsonAtomic(this.modelsPath, models)
      return { created: index < 0, model: redactModel(model, this.loadConfig()) }
    } finally {
      release()
    }
  }

  private loadRecentProjects(): Array<RecentProjectEntry & { exists: boolean; hasDatabase: boolean }> {
    const raw = readJsonSafe<unknown>(this.recentProjectsPath, [])
    if (!Array.isArray(raw)) return []
    const items: Array<RecentProjectEntry & { exists: boolean; hasDatabase: boolean }> = []
    for (const entry of raw) {
      if (!isRecord(entry) || typeof entry.path !== 'string' || !entry.path.trim()) continue
      const projectPath = path.resolve(entry.path)
      const dbPath = path.join(projectPath, CANONICAL_PROJECT_DIRECTORY, CANONICAL_PROJECT_DATABASE)
      items.push({
        id: typeof entry.id === 'string' ? entry.id : path.basename(projectPath),
        name: typeof entry.name === 'string' ? entry.name : path.basename(projectPath),
        path: projectPath,
        ...(typeof entry.updatedAt === 'string' ? { updatedAt: entry.updatedAt } : {}),
        exists: fs.existsSync(projectPath),
        hasDatabase: fs.existsSync(dbPath),
      })
    }
    return items
  }

  private loadPrompts(): AppPromptTemplate[] {
    if (!fs.existsSync(this.promptsDir)) return []
    const canonicalDir = fs.realpathSync.native(this.promptsDir)
    const templates: AppPromptTemplate[] = []
    for (const entry of fs.readdirSync(canonicalDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      try {
        const fullPath = fs.realpathSync.native(path.join(canonicalDir, entry.name))
        if (!isContainedPath(canonicalDir, fullPath)) continue
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as unknown
        if (isRecord(parsed) && typeof parsed.key === 'string') {
          templates.push(parsed as unknown as AppPromptTemplate)
        }
      } catch {
        // 忽略单个损坏模板文件。
      }
    }
    return templates
  }

  private loadAllSkills(): SkillRecord[] {
    const records: SkillRecord[] = []
    for (const builtin of getBuiltinWritingSkills()) {
      const inspection = builtin.writingSkill ?? inspectWritingSkillMarkdown(builtin.content)
      records.push({
        skillId: `builtin:${builtin.metadata.name}`,
        name: builtin.metadata.name,
        displayName: builtin.metadata.displayName ?? builtin.metadata.name,
        description: builtin.metadata.description,
        source: 'builtin',
        version: builtin.metadata.version,
        language: inspection.metadata.language,
        suggestedStage: inspection.suggestedStage,
        compatible: inspection.compatible,
        reasons: inspection.reasons,
        utf8Bytes: inspection.utf8Bytes,
        content: builtin.content,
        localizedContent: builtin.localizedContent,
      })
    }

    if (fs.existsSync(this.skillsDir)) {
      const canonicalSkillsDir = fs.realpathSync.native(this.skillsDir)
      for (const entry of fs.readdirSync(canonicalSkillsDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue
        try {
          const baseDir = fs.realpathSync.native(path.join(canonicalSkillsDir, entry.name))
          if (!isContainedPath(canonicalSkillsDir, baseDir)) continue
          const filePath = fs.realpathSync.native(path.join(baseDir, 'SKILL.md'))
          if (!isContainedPath(baseDir, filePath) || !fs.statSync(filePath).isFile()) continue
          const raw = fs.readFileSync(filePath, 'utf8')
          const bundle = readInstalledWritingSkillBundle(rel => readInstalledSkillFile(baseDir, rel))
          const inspection = inspectWritingSkillMarkdown(raw)
          const mergedContent = bundle.status === 'intact' && bundle.files.length > 0
            ? [
                inspection.content,
                ...bundle.files.map(file => `\n\n--- ${file.path} ---\n${file.content}`),
              ].join('')
            : inspection.content
          const damaged = bundle.status === 'damaged'
          records.push({
            skillId: `user:${entry.name}`,
            name: entry.name,
            displayName: inspection.metadata.displayName ?? inspection.metadata.name ?? entry.name,
            description: inspection.metadata.description,
            source: 'user',
            version: inspection.metadata.version,
            language: inspection.metadata.language,
            suggestedStage: inspection.suggestedStage,
            compatible: inspection.compatible && !damaged,
            reasons: damaged ? [...inspection.reasons, 'bundle-damaged'] : inspection.reasons,
            utf8Bytes: Buffer.byteLength(mergedContent, 'utf8'),
            content: mergedContent,
          })
        } catch {
          // 单个用户 Skill 读取异常不阻断其它 Skill。
        }
      }
    }

    return records
  }

  private resolveValidatedProject(rawPath: unknown): { projectPath: string; dbPath: string; canonicalDir: string; projectId: string } {
    let targetPath = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : ''
    if (!targetPath) {
      const recent = this.loadRecentProjects().find(item => item.hasDatabase)
      if (!recent) throw new Error('No Pagekin project found. Provide projectPath or open a project in Pagekin first.')
      targetPath = recent.path
    }
    const resolved = path.resolve(targetPath)
    const canonicalDir = path.join(resolved, CANONICAL_PROJECT_DIRECTORY)
    const manifestPath = path.join(canonicalDir, 'project.json')
    const dbPath = path.join(canonicalDir, CANONICAL_PROJECT_DATABASE)
    if (!fs.existsSync(manifestPath) || !fs.existsSync(dbPath)) {
      throw new Error(`Not a valid Pagekin project directory: ${resolved}`)
    }
    const manifestInfo = fs.lstatSync(manifestPath)
    const dbInfo = fs.lstatSync(dbPath)
    if (!fs.lstatSync(canonicalDir).isDirectory() || !manifestInfo.isFile() || !dbInfo.isFile()
      || manifestInfo.nlink !== 1 || dbInfo.nlink !== 1) {
      throw new Error('Refusing linked or invalid project storage files.')
    }
    const manifest = parseCanonicalProjectManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')))
    return { projectPath: resolved, dbPath, canonicalDir, projectId: manifest.projectId }
  }

  private readProjectSkillBindings(projectPath: string): Partial<Record<WritingSkillStage, string>> {
    const filePath = path.join(projectPath, CANONICAL_PROJECT_DIRECTORY, 'writing-skills.json')
    const parsed = readJsonSafe<{ version?: unknown; bindings?: unknown }>(filePath, {})
    if (parsed.version !== 1 || !isRecord(parsed.bindings)) return {}
    const result: Partial<Record<WritingSkillStage, string>> = {}
    for (const stage of WRITING_SKILL_STAGES) {
      const val = parsed.bindings[stage]
      if (typeof val === 'string' && SKILL_ID_PATTERN.test(val)) {
        result[stage] = val
      }
    }
    return result
  }

  private writeProjectSkillBinding(projectPath: string, stage: WritingSkillStage, skillId: string | null): Partial<Record<WritingSkillStage, string>> {
    const current = this.readProjectSkillBindings(projectPath)
    const next: Partial<Record<WritingSkillStage, string>> = { ...current }
    if (skillId === null || skillId === '') {
      delete next[stage]
    } else {
      const skills = this.loadAllSkills()
      const matched = skills.find(skill => skill.skillId === skillId)
      if (!matched) throw new Error(`Writing skill not found: ${skillId}`)
      if (!matched.compatible) throw new Error(`Writing skill is not compatible: ${skillId}`)
      next[stage] = skillId
    }
    const filePath = path.join(projectPath, CANONICAL_PROJECT_DIRECTORY, 'writing-skills.json')
    writeJsonAtomic(filePath, { version: 1, bindings: next })
    return next
  }

  private withProjectDb<T>(dbPath: string, readonly: boolean, fn: (db: BetterSqlite3.Database) => T): T {
    const db = this.openDatabase(dbPath, { readonly, fileMustExist: true })
    try {
      db.pragma('busy_timeout = 5000')
      return fn(db)
    } finally {
      db.close()
    }
  }

  private resolveEmbeddingConfig(): {
    protocol: 'openai' | 'gemini'
    model: EmbeddingModel & { modelName: string }
    profile: ModelProfile
  } | null {
    const config = this.loadConfig()
    const configuredEmbeddingModelId = config.defaultEmbeddingModelId
    const targetModelId = configuredEmbeddingModelId || config.defaultModelId
    if (!targetModelId) return null
    const model = this.loadModels().find(candidate => candidate.id === targetModelId)
    if (!model) return null
    if (!configuredEmbeddingModelId && Array.isArray(model.purposes) && !model.purposes.includes('embedding')) return null
    const protocol = modelProtocolTraits(model.protocol).embedding
    if (!protocol) return null
    return {
      protocol,
      model: {
        provider: model.provider ?? '',
        baseUrl: embeddingBaseUrlFor(model.protocol, model.baseUrl ?? ''),
        apiKey: model.apiKey ?? '',
        modelName: model.modelName,
        embeddingOptions: model.embeddingOptions,
      },
      profile: model,
    }
  }

  private readFinalizedKnowledgeDocumentChapters(dbPath: string): Map<string, number> {
    return this.withProjectDb(dbPath, true, (db) => {
      const hasTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = 'finalization_outbox'").get(),
      )
      if (!hasTable) return new Map<string, number>()
      const rows = db.prepare(`
        SELECT knowledge_document_id, chapter_number
        FROM finalization_outbox
        WHERE knowledge_document_id != ''
      `).all() as Array<{ knowledge_document_id: string; chapter_number: number }>
      return new Map(rows.map(row => [row.knowledge_document_id, Number(row.chapter_number)]))
    })
  }

  private async ensureProjectDataAdmitted(projectPath: string): Promise<void> {
    const { activateCanonicalProjectData, getProjectDataRoot } = await import('../services/project-data-locator')
    try {
      getProjectDataRoot(projectPath)
      return
    } catch {
      // 未登记或清单已变化，继续执行只读校验并登记。
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        activateCanonicalProjectData(projectPath)
        return
      } catch (error) {
        if (attempt < 2 && error instanceof Error && error.message === 'PROJECT_MIGRATION_SOURCE_CHANGED') {
          await new Promise(resolve => setTimeout(resolve, 150))
          continue
        }
        throw error
      }
    }
  }

  private async withConfiguredProxy<T>(fn: () => Promise<T>): Promise<T> {
    const proxy = this.loadConfig().proxy
    if (!proxy?.enabled) return fn()
    const { applyNetworkProxy } = await import('../network-proxy')
    const restore = applyNetworkProxy(proxy)
    try {
      return await fn()
    } finally {
      restore()
    }
  }

  getToolDefinitions() {
    return [
      {
        name: 'pagekin_get_settings',
        description: 'Read Pagekin global settings, default models, stage model routing, and appearance preferences.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'pagekin_update_settings',
        description: 'Update safe Pagekin global settings including defaultModelId, stageModelIds, theme, locale, editor font/size, and autoSaveInterval.',
        inputSchema: {
          type: 'object',
          properties: {
            theme: { type: 'string', description: 'UI theme (e.g. light or dark).' },
            locale: { type: 'string', enum: ['zh-CN', 'en-US', 'ja-JP'] },
            defaultModelId: { type: ['string', 'null'] },
            defaultEmbeddingModelId: { type: ['string', 'null'] },
            defaultRerankModelId: { type: ['string', 'null'] },
            stageModelIds: {
              type: 'object',
              description: 'Map of stage (planning/drafting/review/refinement/finalization) to modelId or null.',
            },
            editorFontSize: { type: 'number' },
            editorFontFamily: { type: 'string' },
            autoSaveInterval: { type: 'number' },
            autoOpenNextChapterAfterFinalize: { type: 'boolean' },
          },
        },
      },
      {
        name: 'pagekin_list_models',
        description: 'List all configured Pagekin AI models (API keys redacted), with default and stage assignments.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'pagekin_save_api_model',
        description: 'Create or edit a writing API model in Pagekin settings. Omit id to reuse a matching name, provider, endpoint and model. Omitted settings on an edit are preserved. Returns a redacted profile. Use pagekin_update_settings to assign defaults.',
        inputSchema: apiModelSchema,
      },
      {
        name: 'pagekin_test_api_model',
        description: 'Send one short text-generation request using a saved writing API model and its provider quota. Uses the stored key and configured proxy. Returns connection status and HTTP error status when available.',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      },
      {
        name: 'pagekin_list_prompts',
        description: 'List custom global prompt templates stored in Pagekin.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'pagekin_get_prompt',
        description: 'Read a specific customized global prompt template by key and writingLanguage.',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Prompt template identifier.' },
            writingLanguage: { type: 'string', enum: ['zh-CN', 'en-US'] },
          },
          required: ['key'],
        },
      },
      {
        name: 'pagekin_save_prompt',
        description: 'Save or update a global prompt template in Pagekin.',
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Prompt template identifier (letters, digits, ., _, -).' },
            writingLanguage: { type: 'string', enum: ['zh-CN', 'en-US'] },
            name: { type: 'string' },
            description: { type: 'string' },
            systemPrompt: { type: 'string' },
            userPrompt: { type: 'string' },
          },
          required: ['key', 'systemPrompt', 'userPrompt'],
        },
      },
      {
        name: 'pagekin_list_skills',
        description: 'List all built-in and user writing skills in Pagekin, optionally including bindings for a novel project.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Optional Pagekin project directory to include stage bindings.' },
          },
        },
      },
      {
        name: 'pagekin_get_skill',
        description: 'Read the full prompt content of a Pagekin writing skill by skillId (e.g. builtin:long-form-continuity or user:my-skill).',
        inputSchema: {
          type: 'object',
          properties: {
            skillId: { type: 'string' },
            writingLanguage: { type: 'string', enum: ['zh-CN', 'en-US'] },
          },
          required: ['skillId'],
        },
      },
      {
        name: 'pagekin_install_skill',
        description: 'Install a self-contained prompt-only writing skill (SKILL.md markdown) into Pagekin user skill library.',
        inputSchema: {
          type: 'object',
          properties: {
            markdownContent: { type: 'string', description: 'Full SKILL.md markdown content with YAML frontmatter.' },
            overwrite: { type: 'boolean', description: 'Whether to overwrite an existing user skill of the same name.' },
          },
          required: ['markdownContent'],
        },
      },
      {
        name: 'pagekin_bind_project_skill',
        description: 'Bind or unbind a writing skill to a stage (planning, drafting, review, refinement) of a Pagekin novel project.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            stage: { type: 'string', enum: ['planning', 'drafting', 'review', 'refinement'] },
            skillId: { type: ['string', 'null'], description: 'Skill ID (e.g. builtin:long-form-continuity) or null to unbind.' },
          },
          required: ['stage'],
        },
      },
      {
        name: 'pagekin_list_projects',
        description: 'List recent Pagekin novel projects with paths and database status.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'pagekin_get_project_core',
        description: 'Read novel setup, story architecture, core outline, worldbuilding, synopsis, and bound writing skills for a Pagekin project.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
          },
        },
      },
      {
        name: 'pagekin_update_project_core',
        description: 'Update editable novel setup/architecture fields in project_core. Recommended dropdown values: genre in [玄幻, 仙侠, 都市, 科幻, 历史, 军事, 游戏, 末世, 悬疑, 灵异, 言情, 古言, 现言, 奇幻, 武侠, 轻小说, 同人, 职场]; targetAudience in [男频, 女频, 双性向, 全龄]; plotStructure in [three_act, heros_journey, save_the_cat, kishotenketsu, multi_thread, freeform]; narrativePov in [third_limited, first_person, third_omniscient, multi_pov]; writingLanguage in [zh-CN, en-US]. Put detailed sub-genres in subGenre.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            updates: {
              type: 'object',
              description: 'Partial ProjectCoreData fields: projectName, genre, subGenre, targetAudience, totalChapters, wordsPerChapter, writingLanguage, creativeStrategy, plotStructure, narrativePov, writingStyle, referenceWorks, globalGuidance, goldenFinger, coreOutline, worldSetting, protagonistProfile, premise, worldbuilding, synopsis, characterStates.',
            },
          },
          required: ['updates'],
        },
      },
      {
        name: 'pagekin_list_characters',
        description: 'List character cards and dynamic current states for a Pagekin novel project.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            role: { type: 'string', enum: ['protagonist', 'supporting', 'antagonist', 'minor'] },
          },
        },
      },
      {
        name: 'pagekin_upsert_characters',
        description: 'Create or update structured character cards and relationships directly in Pagekin SQLite database (also refreshes characters_arch projection). Always use this instead of writing loose markdown files.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            characters: {
              type: 'array',
              description: 'Character records to create (new name) or update (existing name).',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['protagonist', 'supporting', 'antagonist', 'minor'] },
                  gender: { type: 'string' },
                  age: { type: ['string', 'number'] },
                  appearance: { type: 'string' },
                  personality: { type: 'string' },
                  background: { type: 'string' },
                  abilities: { type: 'string' },
                  motivation: { type: 'string' },
                  arc: { type: 'string' },
                  notes: { type: 'string' },
                  relationships: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        target: { type: 'string' },
                        relation: { type: 'string' },
                      },
                      required: ['target', 'relation'],
                    },
                  },
                },
                required: ['name', 'role'],
              },
            },
          },
          required: ['characters'],
        },
      },
      {
        name: 'pagekin_list_blueprints',
        description: 'List chapter blueprints for a Pagekin novel project, optionally filtered by chapter number range.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            startChapter: { type: 'number' },
            endChapter: { type: 'number' },
          },
        },
      },
      {
        name: 'pagekin_upsert_blueprints',
        description: 'Create or update chapter blueprints directly in Pagekin SQLite database so they appear immediately in the Blueprint and Manuscript stages. Always use this instead of writing loose markdown files.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            blueprints: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  chapterNumber: { type: 'number' },
                  title: { type: 'string' },
                  role: { type: 'string', description: 'Chapter pacing role (e.g. 开篇, 铺垫, 发展, 高潮, 收束).' },
                  purpose: { type: 'string' },
                  keyEvents: { type: 'string' },
                  characters: { type: 'array', items: { type: 'string' } },
                  suspenseHook: { type: 'string' },
                  userGuidance: { type: 'string' },
                  notes: { type: 'string' },
                },
                required: ['chapterNumber', 'title'],
              },
            },
          },
          required: ['blueprints'],
        },
      },
      {
        name: 'pagekin_get_plot_tree',
        description: 'Read the saved story timeline (剧情树) with main and subplot tracks, planned and occurred events, and source references. Reports whether the snapshot is current, stale, invalid, or missing. If missing, use pagekin_list_blueprints and pagekin_list_foreshadowing to inspect the source material.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
          },
        },
      },
      {
        name: 'pagekin_list_foreshadowing',
        description: 'Read the project’s narrative threads (伏笔线索), including their planted or resolved status, target chapters, assignments, and confirmed events with evidence.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
          },
        },
      },
      {
        name: 'pagekin_get_knowledge_status',
        description: 'Inspect the project knowledge base (知识库) statistics, retrieval index coverage (keyword vs semantic vectors), vectorless chunk count, and active retrieval/rerank model configuration without making network requests. Keyword search always works locally with zero embedding model.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
          },
        },
      },
      {
        name: 'pagekin_list_knowledge_documents',
        description: 'List documents in the project knowledge base (知识库), distinguishing imported materials from finalized chapters, with document IDs, display names, and indexed chunk counts.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            source: {
              type: 'string',
              enum: ['all', 'imported', 'chapters'],
              description: 'Optional filter: all (default), imported (user materials), or chapters (auto-added finalized chapters).',
            },
          },
        },
      },
      {
        name: 'pagekin_read_knowledge_document',
        description: 'Read the full text of a knowledge base document by docId or fileName (with or without extension). Falls back to ordered indexed chunks when no stored original copy is present.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            docId: { type: 'string', description: 'Document ID from pagekin_list_knowledge_documents.' },
            fileName: { type: 'string', description: 'Document display file name (exact or without extension).' },
          },
        },
      },
      {
        name: 'pagekin_search_knowledge',
        description: 'Search the project knowledge base. Uses local BM25 full-text keyword search by default with zero API calls, and automatically uses semantic vector search when an embedding model and active vector index are ready (unless mode="fts").',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            query: { type: 'string', minLength: 1, description: 'Keywords or a short phrase to search for.' },
            topK: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum number of passages; defaults to 5.' },
            mode: { type: 'string', enum: ['auto', 'fts', 'hybrid'], description: 'Search mode: auto (default, vector when indexed else local FTS), fts (local keyword only), or hybrid.' },
            includeReference: { type: 'boolean', description: 'Include reference-import corpus documents; defaults to true.' },
          },
          required: ['query'],
        },
      },
      {
        name: 'pagekin_import_knowledge_document',
        description: 'Import a new text or markdown document directly into the project knowledge base (知识库). Works with zero embedding model (FTS-only) or automatically embeds when an embedding model and vector index are active.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            fileName: { type: 'string', description: 'Display file name (e.g. "01_世界观设定.md"). Must not contain path separators.' },
            content: { type: 'string', description: 'Full text content of the document to import.' },
            skipEmbedding: { type: 'boolean', description: 'When true, store and index locally for keyword search without calling any embedding API.' },
          },
          required: ['fileName', 'content'],
        },
      },
      {
        name: 'pagekin_update_knowledge_document',
        description: 'Update the stored project copy of an imported knowledge base document and optionally reindex it locally (default reindex=true). Finalized chapters cannot be modified here.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            docId: { type: 'string', description: 'Document ID from pagekin_list_knowledge_documents.' },
            content: { type: 'string', description: 'Replacement full text content.' },
            reindex: { type: 'boolean', description: 'Immediately rebuild local FTS chunks for this document (default true).' },
          },
          required: ['docId', 'content'],
        },
      },
      {
        name: 'pagekin_delete_knowledge_document',
        description: 'Delete an imported document and its indexed chunks from the project knowledge base. Finalized chapters cannot be deleted here.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            docId: { type: 'string', description: 'Document ID from pagekin_list_knowledge_documents.' },
          },
          required: ['docId'],
        },
      },
      {
        name: 'pagekin_backfill_knowledge_vectors',
        description: 'Build or rebuild semantic vector embeddings for all knowledge base chunks using the configured retrieval (embedding) model. Not required for local keyword search; use pagekin_update_settings with defaultEmbeddingModelId: null to disable embedding instead.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
          },
        },
      },
      {
        name: 'pagekin_list_chapters',
        description: 'List chapter draft/finalized versions and word counts for a Pagekin novel project.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            status: { type: 'string', enum: ['draft', 'finalized', 'archived'] },
          },
        },
      },
      {
        name: 'pagekin_list_chapter_versions',
        description: 'Read version history (版本历史) for one chapter, including historical drafts, revisions, finalized and superseded versions, and stale dependency flags. Pass a returned draftId to pagekin_read_chapter to read that exact version.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            chapterNumber: { type: 'integer', minimum: 1 },
          },
          required: ['chapterNumber'],
        },
      },
      {
        name: 'pagekin_read_chapter',
        description: 'Read the full prose of a chapter by chapterNumber (prefers latest finalized, or latest draft if not finalized, or a specific draftId).',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            chapterNumber: { type: 'number' },
            draftId: { type: 'number' },
          },
        },
      },
      {
        name: 'pagekin_save_chapter',
        description: 'Create a new chapter draft or update an existing non-finalized draft directly in Pagekin SQLite database so it appears immediately in the Manuscript stage. Always use this instead of writing loose chapter markdown files.',
        inputSchema: {
          type: 'object',
          properties: {
            projectPath: { type: 'string', description: 'Project directory; defaults to most recent project.' },
            chapterNumber: { type: 'number' },
            content: { type: 'string', description: 'Full chapter prose content.' },
            source: { type: 'string', enum: ['write', 'rewrite'] },
            draftId: { type: 'number', description: 'Optional existing non-finalized draft ID to update in place.' },
            createNewVersion: { type: 'boolean', description: 'Set true to force creating a new draft version even if a working draft already exists.' },
          },
          required: ['chapterNumber', 'content'],
        },
      },
    ]
  }

  getResourceDefinitions() {
    return [
      { uri: 'pagekin://settings', name: 'Pagekin Settings', description: 'Global Pagekin settings and stage model routing', mimeType: 'application/json' },
      { uri: 'pagekin://models', name: 'Pagekin Models', description: 'Configured AI models (redacted)', mimeType: 'application/json' },
      { uri: 'pagekin://skills', name: 'Pagekin Writing Skills', description: 'Built-in and user writing skills catalog', mimeType: 'application/json' },
      { uri: 'pagekin://projects', name: 'Pagekin Projects', description: 'Recent novel projects in Pagekin library', mimeType: 'application/json' },
    ]
  }

  getPromptDefinitions() {
    return this.loadAllSkills()
      .filter(skill => skill.compatible)
      .map(skill => ({
        name: `skill:${skill.skillId}`,
        description: `${skill.displayName} (${skill.suggestedStage}) — ${skill.description}`,
        arguments: [
          {
            name: 'writingLanguage',
            description: 'Optional writing language: zh-CN or en-US',
            required: false,
          },
        ],
      }))
  }

  async handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (!isRecord(request) || typeof request.method !== 'string' || (request.jsonrpc !== undefined && request.jsonrpc !== '2.0')) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    if (!['tools/call', 'resources/read', 'prompts/get'].includes(request.method)) return this.dispatch(request)
    const name = isRecord(request.params) ? request.params.name : undefined
    const knownTool = request.method === 'tools/call' && PAGEKIN_BUILTIN_MCP_TOOLS.find(tool => tool.name === name)
    const finish = startProtocolCall('mcp-server', knownTool ? knownTool.name : request.method, () => this.dataRoot)
    let ok = false
    try {
      const response = await this.dispatch(request)
      ok = Boolean(response && !response.error && !(isRecord(response.result) && response.result.isError === true))
      return response
    } finally { finish(ok ? 'success' : 'failure') }
  }

  private async dispatch(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = request.id ?? null
    if (request.method === 'notifications/initialized' || request.method.startsWith('notifications/')) {
      return null
    }

    try {
      switch (request.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: isRecord(request.params) && typeof request.params.protocolVersion === 'string'
                && SUPPORTED_PROTOCOL_VERSIONS.includes(request.params.protocolVersion)
                ? request.params.protocolVersion : '2024-11-05',
              capabilities: {
                tools: {},
                resources: {},
                prompts: {},
              },
              serverInfo: {
                name: 'pagekin',
                version: appVersion,
              },
            },
          }

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} }

        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: this.getToolDefinitions() } }

        case 'tools/call': {
          const params = isRecord(request.params) ? request.params : {}
          const toolName = typeof params.name === 'string' ? params.name : ''
          const args = isRecord(params.arguments) ? params.arguments : {}
          const result = await this.callTool(toolName, args)
          return { jsonrpc: '2.0', id, result }
        }

        case 'resources/list':
          return { jsonrpc: '2.0', id, result: { resources: this.getResourceDefinitions() } }

        case 'resources/read': {
          const params = isRecord(request.params) ? request.params : {}
          const uri = typeof params.uri === 'string' ? params.uri : ''
          return { jsonrpc: '2.0', id, result: { contents: [this.readResource(uri)] } }
        }

        case 'prompts/list':
          return { jsonrpc: '2.0', id, result: { prompts: this.getPromptDefinitions() } }

        case 'prompts/get': {
          const params = isRecord(request.params) ? request.params : {}
          const name = typeof params.name === 'string' ? params.name : ''
          const promptArgs = isRecord(params.arguments) ? params.arguments : {}
          return { jsonrpc: '2.0', id, result: this.getPrompt(name, promptArgs) }
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${request.method}` },
          }
      }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  private readResource(uri: string) {
    const config = this.loadConfig()
    if (uri === 'pagekin://settings') {
      return {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(this.publicSettings(config), null, 2),
      }
    }
    if (uri === 'pagekin://models') {
      const models = this.loadModels().map(model => redactModel(model, config))
      return { uri, mimeType: 'application/json', text: JSON.stringify(models, null, 2) }
    }
    if (uri === 'pagekin://skills') {
      const skills = this.loadAllSkills().map(summarizeSkill)
      return { uri, mimeType: 'application/json', text: JSON.stringify(skills, null, 2) }
    }
    if (uri === 'pagekin://projects') {
      return { uri, mimeType: 'application/json', text: JSON.stringify(this.loadRecentProjects(), null, 2) }
    }
    throw new Error(`Unknown Pagekin resource URI: ${uri}`)
  }

  private getPrompt(name: string, args: Record<string, unknown>) {
    const skillId = name.startsWith('skill:') ? name.slice('skill:'.length) : name
    const skill = this.loadAllSkills().find(candidate => candidate.skillId === skillId)
    if (!skill) throw new Error(`Unknown Pagekin skill prompt: ${name}`)
    const lang = args.writingLanguage === 'en-US' ? 'en-US' : 'zh-CN'
    const text = skill.localizedContent?.[lang] ?? skill.content
    return {
      description: `${skill.displayName} (${skill.suggestedStage})`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text,
          },
        },
      ],
    }
  }

  private publicSettings(config: GlobalConfig) {
    return {
      theme: config.theme,
      locale: config.locale ?? 'zh-CN',
      defaultModelId: config.defaultModelId,
      defaultEmbeddingModelId: config.defaultEmbeddingModelId ?? null,
      defaultRerankModelId: config.defaultRerankModelId ?? null,
      stageModelIds: parseStageModelIds(config.stageModelIds),
      editorFontSize: config.editorFontSize,
      editorFontFamily: config.editorFontFamily,
      autoSaveInterval: config.autoSaveInterval,
      autoOpenNextChapterAfterFinalize: Boolean(config.autoOpenNextChapterAfterFinalize),
      proxy: config.proxy
        ? {
            enabled: Boolean(config.proxy.enabled),
            type: config.proxy.type,
            host: config.proxy.host,
            port: config.proxy.port,
          }
        : undefined,
    }
  }

  private async callTool(name: string, args: Record<string, unknown>) {
    try {
      switch (name) {
        case 'pagekin_get_settings': {
          return textResult(this.publicSettings(this.loadConfig()))
        }

        case 'pagekin_update_settings': {
          const current = this.loadConfig()
          const models = this.loadModels()
          const next: GlobalConfig = { ...current }

          if (typeof args.theme === 'string' && args.theme.trim()) next.theme = args.theme.trim()
          if (args.locale === 'zh-CN' || args.locale === 'en-US' || args.locale === 'ja-JP') {
            next.locale = args.locale
          }
          if (typeof args.editorFontSize === 'number' && Number.isFinite(args.editorFontSize) && args.editorFontSize >= 10 && args.editorFontSize <= 36) {
            next.editorFontSize = Math.round(args.editorFontSize)
          }
          if (typeof args.editorFontFamily === 'string' && args.editorFontFamily.trim()) {
            next.editorFontFamily = args.editorFontFamily.trim()
          }
          if (typeof args.autoSaveInterval === 'number' && Number.isFinite(args.autoSaveInterval) && args.autoSaveInterval >= 5 && args.autoSaveInterval <= 600) {
            next.autoSaveInterval = Math.round(args.autoSaveInterval)
          }
          if (typeof args.autoOpenNextChapterAfterFinalize === 'boolean') {
            next.autoOpenNextChapterAfterFinalize = args.autoOpenNextChapterAfterFinalize
          }
          if (args.defaultModelId === null) {
            next.defaultModelId = null
          } else if (typeof args.defaultModelId === 'string') {
            const validId = availableGenerationModelId(models, args.defaultModelId)
            if (!validId) throw new Error(`Generation model not found: ${args.defaultModelId}`)
            next.defaultModelId = validId
          }
          if (args.defaultEmbeddingModelId === null) {
            next.defaultEmbeddingModelId = null
          } else if (typeof args.defaultEmbeddingModelId === 'string') {
            const exists = models.some(model => model.id === args.defaultEmbeddingModelId && model.purposes?.includes('embedding'))
            if (!exists) throw new Error(`Embedding model not found: ${args.defaultEmbeddingModelId}`)
            next.defaultEmbeddingModelId = args.defaultEmbeddingModelId
          }
          if (args.defaultRerankModelId === null) {
            next.defaultRerankModelId = null
          } else if (typeof args.defaultRerankModelId === 'string') {
            const exists = models.some(model => model.id === args.defaultRerankModelId && model.purposes?.includes('rerank'))
            if (!exists) throw new Error(`Rerank model not found: ${args.defaultRerankModelId}`)
            next.defaultRerankModelId = args.defaultRerankModelId
          }
          if (isRecord(args.stageModelIds)) {
            let stages = parseStageModelIds(current.stageModelIds)
            for (const [stage, rawModelId] of Object.entries(args.stageModelIds)) {
              if (!isModelStage(stage)) throw new Error(`Invalid stage: ${stage}`)
              if (rawModelId === null || rawModelId === '') {
                stages = assignStageModel(stages, stage, null)
              } else if (typeof rawModelId === 'string') {
                const validId = availableGenerationModelId(models, rawModelId)
                if (!validId) throw new Error(`Generation model not found for stage ${stage}: ${rawModelId}`)
                stages = assignStageModel(stages, stage, validId)
              } else {
                throw new Error(`Invalid modelId for stage ${stage}`)
              }
            }
            next.stageModelIds = stages
          }

          writeJsonAtomic(this.configPath, next)
          return textResult({ updated: true, settings: this.publicSettings(next) })
        }

        case 'pagekin_list_models': {
          const config = this.loadConfig()
          const models = this.loadModels().map(model => redactModel(model, config))
          return textResult({ count: models.length, models })
        }

        case 'pagekin_save_api_model':
          return textResult(this.saveApiModel(args))

        case 'pagekin_test_api_model': {
          const model = this.loadModels().find(m => m.id === args.id)
          if (!model || !isWritingApiModel(model)) throw new Error('Select a saved writing API model by ID.')
          const { connectionTestTimeoutMs, probeGenerationConnection } = await import('../llm/generation-connection-test')
          const { applyNetworkProxy } = await import('../network-proxy')
          const proxy = this.loadConfig().proxy
          const restore = proxy?.enabled ? applyNetworkProxy(proxy) : undefined
          const signal = AbortSignal.timeout(connectionTestTimeoutMs(model))
          try {
            const result = await probeGenerationConnection(model, signal)
            // Remote errors and completions may echo credentials or prompts. Only return status.
            if (result.success) return textResult({ success: true, id: model.id })
            return textResult({ success: false, id: model.id, reason: signal.aborted ? 'timeout' : result.finishReason, httpStatus: result.httpFailure?.status }, true)
          } catch {
            return textResult({ success: false, id: model.id, reason: signal.aborted ? 'timeout' : 'connection_failed' }, true)
          } finally {
            restore?.()
          }
        }

        case 'pagekin_list_prompts': {
          const templates = this.loadPrompts()
          return textResult({
            count: templates.length,
            templates: templates.map(tpl => ({
              key: tpl.key,
              name: tpl.name,
              description: tpl.description,
              writingLanguage: tpl.writingLanguage ?? 'zh-CN',
              updatedAt: tpl.updatedAt,
            })),
          })
        }

        case 'pagekin_get_prompt': {
          const key = typeof args.key === 'string' ? args.key.trim() : ''
          if (!PROMPT_KEY_PATTERN.test(key)) throw new Error('Invalid prompt key.')
          const lang: WritingLanguage = args.writingLanguage === 'en-US' ? 'en-US' : 'zh-CN'
          const templates = this.loadPrompts()
          const found = templates.find(tpl => tpl.key === key && (tpl.writingLanguage ?? 'zh-CN') === lang)
            ?? templates.find(tpl => tpl.key === key)
          if (!found) return textResult({ found: false, key, writingLanguage: lang })
          return textResult({ found: true, template: found })
        }

        case 'pagekin_save_prompt': {
          const key = typeof args.key === 'string' ? args.key.trim() : ''
          if (!PROMPT_KEY_PATTERN.test(key)) throw new Error('Invalid prompt key.')
          const systemPrompt = typeof args.systemPrompt === 'string' ? args.systemPrompt : ''
          const userPrompt = typeof args.userPrompt === 'string' ? args.userPrompt : ''
          if (!systemPrompt.trim() && !userPrompt.trim()) {
            throw new Error('systemPrompt or userPrompt must be non-empty.')
          }
          const writingLanguage: WritingLanguage = args.writingLanguage === 'en-US' ? 'en-US' : 'zh-CN'
          const template: AppPromptTemplate = {
            key,
            writingLanguage,
            name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : key,
            description: typeof args.description === 'string' ? args.description : '',
            systemPrompt,
            userPrompt,
            updatedAt: new Date().toISOString(),
          }
          const targetPath = path.resolve(this.promptsDir, promptFilename(key, writingLanguage))
          if (!isContainedPath(path.resolve(this.promptsDir), targetPath)) {
            throw new Error('Prompt path escapes prompts directory.')
          }
          writeJsonAtomic(targetPath, template)
          return textResult({ saved: true, template })
        }

        case 'pagekin_list_skills': {
          const skills = this.loadAllSkills().map(summarizeSkill)
          let projectBindings: Partial<Record<WritingSkillStage, string>> | undefined
          if (typeof args.projectPath === 'string' && args.projectPath.trim()) {
            const { projectPath } = this.resolveValidatedProject(args.projectPath)
            projectBindings = this.readProjectSkillBindings(projectPath)
          }
          return textResult({
            count: skills.length,
            skills,
            ...(projectBindings ? { projectBindings } : {}),
          })
        }

        case 'pagekin_get_skill': {
          const skillId = typeof args.skillId === 'string' ? args.skillId.trim() : ''
          const skill = this.loadAllSkills().find(item => item.skillId === skillId || item.name === skillId)
          if (!skill) throw new Error(`Writing skill not found: ${skillId}`)
          const lang: WritingLanguage = args.writingLanguage === 'en-US' ? 'en-US' : 'zh-CN'
          const content = skill.localizedContent?.[lang] ?? skill.content
          return textResult({
            skillId: skill.skillId,
            name: skill.name,
            displayName: skill.displayName,
            description: skill.description,
            source: skill.source,
            suggestedStage: skill.suggestedStage,
            compatible: skill.compatible,
            language: skill.language,
            content,
          })
        }

        case 'pagekin_install_skill': {
          const markdown = typeof args.markdownContent === 'string' ? args.markdownContent : ''
          if (!markdown.trim()) throw new Error('markdownContent is required.')
          if (Buffer.byteLength(markdown, 'utf8') > MAX_WRITING_SKILL_BYTES) {
            throw new Error(`SKILL.md exceeds ${MAX_WRITING_SKILL_BYTES} bytes limit.`)
          }
          const inspection = inspectWritingSkillMarkdown(markdown)
          if (!inspection.compatible) {
            throw new Error(`Skill is not a self-contained writing skill: ${inspection.reasons.join(', ')}`)
          }
          const skillName = inspection.metadata.name
          if (!WRITING_SKILL_NAME_PATTERN.test(skillName) || skillName === '.' || skillName === '..') {
            throw new Error(`Invalid writing skill name: ${skillName}`)
          }
          fs.mkdirSync(this.skillsDir, { recursive: true })
          const canonicalRoot = fs.realpathSync.native(this.skillsDir)
          const targetDir = path.resolve(canonicalRoot, skillName)
          if (!isContainedPath(canonicalRoot, targetDir)) {
            throw new Error('Skill directory escapes skills root.')
          }
          const overwrite = Boolean(args.overwrite)
          if (fs.existsSync(targetDir) && !overwrite) {
            throw new Error(`Writing skill already exists: ${skillName}. Pass overwrite=true to replace.`)
          }
          fs.mkdirSync(targetDir, { recursive: true })
          const targetFile = path.join(targetDir, 'SKILL.md')
          fs.writeFileSync(targetFile, markdown, { encoding: 'utf8', mode: 0o600 })
          return textResult({
            installed: true,
            skillId: `user:${skillName}`,
            name: skillName,
            suggestedStage: inspection.suggestedStage,
            language: inspection.metadata.language,
            utf8Bytes: inspection.utf8Bytes,
          })
        }

        case 'pagekin_bind_project_skill': {
          const stage = args.stage
          if (typeof stage !== 'string' || !WRITING_SKILL_STAGES.includes(stage as WritingSkillStage)) {
            throw new Error(`Invalid writing skill stage: ${String(stage)}`)
          }
          const { projectPath } = this.resolveValidatedProject(args.projectPath)
          const skillId = args.skillId === undefined || args.skillId === null
            ? null
            : typeof args.skillId === 'string'
              ? args.skillId.trim() || null
              : (() => { throw new Error('skillId must be a string or null.') })()
          const bindings = this.writeProjectSkillBinding(projectPath, stage as WritingSkillStage, skillId)
          return textResult({ projectPath, stage, skillId, bindings })
        }

        case 'pagekin_list_projects': {
          const projects = this.loadRecentProjects()
          return textResult({ count: projects.length, projects })
        }

        case 'pagekin_get_project_core': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const core = this.withProjectDb(dbPath, true, (db) => {
            const row = db.prepare('SELECT * FROM project_core WHERE id = ?').get('main') as Record<string, unknown> | undefined
            return row ? parseProjectCoreRow(row) : null
          })
          const skillBindings = this.readProjectSkillBindings(projectPath)
          return textResult({ projectPath, core, skillBindings })
        }

        case 'pagekin_update_project_core': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const updates = isRecord(args.updates) ? args.updates : null
          if (!updates) throw new Error('updates object is required.')
          if (Object.hasOwn(updates, 'charactersArch')) {
            throw new Error('charactersArch is read-only; manage characters via character records.')
          }
          const clauses: string[] = []
          const values: unknown[] = []
          for (const [camel, col] of Object.entries(PROJECT_CORE_MUTABLE_COLUMNS)) {
            if (!Object.hasOwn(updates, camel)) continue
            clauses.push(`${col} = ?`)
            values.push(
              camel === 'narrativeThreadDormantChapterThreshold'
                ? resolveNarrativeThreadDormantThreshold(updates[camel])
                : updates[camel],
            )
          }
          if (clauses.length === 0) {
            throw new Error('No editable project_core fields provided in updates.')
          }
          clauses.push("updated_at = datetime('now')")
          values.push('main')

          const core = this.withProjectDb(dbPath, false, (db) => {
            db.prepare("INSERT OR IGNORE INTO project_core (id, project_name) VALUES ('main', ?)").run(
              typeof updates.projectName === 'string' && updates.projectName.trim()
                ? updates.projectName.trim()
                : path.basename(projectPath),
            )
            db.prepare(`UPDATE project_core SET ${clauses.join(', ')} WHERE id = ?`).run(...values)
            const row = db.prepare('SELECT * FROM project_core WHERE id = ?').get('main') as Record<string, unknown> | undefined
            return row ? parseProjectCoreRow(row) : null
          })
          return textResult({ updated: true, projectPath, core })
        }

        case 'pagekin_upsert_characters': {
          const { projectPath, dbPath, projectId } = this.resolveValidatedProject(args.projectPath)
          if (!Array.isArray(args.characters) || args.characters.length === 0) {
            throw new Error('characters must be a non-empty array.')
          }
          const normalizedInputs = args.characters.map((raw, idx) => {
            if (!isRecord(raw) || typeof raw.name !== 'string' || !raw.name.trim()) {
              throw new Error(`characters[${idx}].name is required.`)
            }
            const name = raw.name.trim()
            const role = normalizeCharacterRole(raw.role)
            const strField = (val: unknown) => typeof val === 'string' ? val.trim() : typeof val === 'number' && Number.isFinite(val) ? String(val) : undefined
            const fields: CharacterIdentityChange['fields'] & { name: string } = {
              name,
              role,
              ...(strField(raw.gender) !== undefined ? { gender: strField(raw.gender)! } : {}),
              ...(strField(raw.age) !== undefined ? { age: strField(raw.age)! } : {}),
              ...(strField(raw.appearance) !== undefined ? { appearance: strField(raw.appearance)! } : {}),
              ...(strField(raw.personality) !== undefined ? { personality: strField(raw.personality)! } : {}),
              ...(strField(raw.background) !== undefined ? { background: strField(raw.background)! } : {}),
              ...(strField(raw.abilities) !== undefined ? { abilities: strField(raw.abilities)! } : {}),
              ...(strField(raw.motivation) !== undefined ? { motivation: strField(raw.motivation)! } : {}),
              ...(strField(raw.arc) !== undefined ? { arc: strField(raw.arc)! } : {}),
              ...(strField(raw.notes) !== undefined ? { notes: strField(raw.notes)! } : {}),
            }
            const relationships: Array<{ target: string; relation: string }> = []
            if (Array.isArray(raw.relationships)) {
              for (const rel of raw.relationships) {
                if (!isRecord(rel) || typeof rel.target !== 'string' || !rel.target.trim() || typeof rel.relation !== 'string' || !rel.relation.trim()) {
                  continue
                }
                relationships.push({ target: rel.target.trim(), relation: rel.relation.trim() })
              }
            }
            return { name, fields, relationships }
          })

          const summary = this.withProjectDb(dbPath, false, (db) => {
            ensureCharacterRosterSchema(db)
            if (!hasCharacterIdentitySchema(db)) {
              throw new Error('Project database requires character identity schema upgrade; open it in Pagekin first.')
            }
            return db.transaction(() => {
              const existingRows = db.prepare(
                "SELECT character_id, name FROM characters WHERE retired = 0 AND character_id IS NOT NULL AND character_id != ''",
              ).all() as Array<{ character_id: string; name: string }>
              const existingByName = new Map(existingRows.map(row => [row.name, row.character_id] as const))
              const identityRevision = (
                db.prepare("SELECT revision FROM character_identity_meta WHERE id = 'main'").get() as { revision: number }
              ).revision

              const creations: Array<{ selectionKey: string; fields: CharacterIdentityChange['fields'] & { name: string } }> = []
              const changeById = new Map<string, CharacterIdentityChange>()
              const selectionKeyByName = new Map<string, string>()

              for (const item of normalizedInputs) {
                const existingId = existingByName.get(item.name)
                if (existingId) {
                  changeById.set(existingId, { characterId: existingId, fields: item.fields })
                } else if (!selectionKeyByName.has(item.name)) {
                  const selectionKey = `mcp-char-${creations.length + 1}`
                  selectionKeyByName.set(item.name, selectionKey)
                  creations.push({ selectionKey, fields: item.fields })
                }
              }
              const changes = [...changeById.values()]

              const existingRelKeys = new Set(
                (db.prepare('SELECT source_character_id, target_character_id, relation FROM character_relationships').all() as Array<{
                  source_character_id: string
                  target_character_id: string
                  relation: string
                }>).map(row => `${row.source_character_id}\u0000${row.target_character_id}\u0000${row.relation}`),
              )

              const relationships: Array<{
                sourceCharacterId?: string
                sourceSelectionKey?: string
                targetCharacterId?: string
                targetSelectionKey?: string
                relation: string
              }> = []
              for (const item of normalizedInputs) {
                const srcId = existingByName.get(item.name)
                const srcKey = selectionKeyByName.get(item.name)
                for (const rel of item.relationships) {
                  if (rel.target === item.name) continue
                  const tgtId = existingByName.get(rel.target)
                  const tgtKey = selectionKeyByName.get(rel.target)
                  if (!tgtId && !tgtKey) continue
                  if (srcId && tgtId && existingRelKeys.has(`${srcId}\u0000${tgtId}\u0000${rel.relation}`)) continue
                  relationships.push({
                    ...(srcId ? { sourceCharacterId: srcId } : { sourceSelectionKey: srcKey }),
                    ...(tgtId ? { targetCharacterId: tgtId } : { targetSelectionKey: tgtKey }),
                    relation: rel.relation,
                  })
                }
              }

              const operationId = `mcp-upsert-characters-${randomUUID()}`
              const contentHash = createHash('sha256').update(JSON.stringify(normalizedInputs), 'utf8').digest('hex')
              const receipt = commitCharacterIdentities(
                db,
                {
                  approval: {
                    operationId,
                    expectedRevision: identityRevision,
                    action: 'author-edit',
                    source: {
                      kind: 'author',
                      source: {
                        projectId,
                        epoch: 'mcp',
                        sourceId: 'pagekin-mcp',
                        revision: identityRevision,
                        contentHash,
                      },
                    },
                  },
                  changes,
                  creations,
                  retireIds: [],
                  relationships,
                  resolutions: [],
                },
                () => true,
              )
              refreshCharacterIdentityProjection(db)
              return {
                createdCount: receipt.created.length,
                updatedCount: changes.length,
                relationshipCount: relationships.length,
                revision: receipt.revision,
              }
            })()
          })
          return textResult({ upserted: true, projectPath, ...summary })
        }

        case 'pagekin_upsert_blueprints': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          if (!Array.isArray(args.blueprints) || args.blueprints.length === 0) {
            throw new Error('blueprints must be a non-empty array.')
          }
          const items = args.blueprints.map((raw, idx) => {
            if (!isRecord(raw) || typeof raw.chapterNumber !== 'number' || !Number.isSafeInteger(raw.chapterNumber) || raw.chapterNumber < 1) {
              throw new Error(`blueprints[${idx}].chapterNumber must be a positive integer.`)
            }
            if (typeof raw.title !== 'string' || !raw.title.trim()) {
              throw new Error(`blueprints[${idx}].title is required.`)
            }
            const characters = Array.isArray(raw.characters)
              ? raw.characters.filter((c): c is string => typeof c === 'string' && c.trim().length > 0).map(c => c.trim())
              : []
            return {
              chapterNumber: raw.chapterNumber,
              title: raw.title.trim(),
              role: typeof raw.role === 'string' ? raw.role.trim() : '',
              purpose: typeof raw.purpose === 'string' ? raw.purpose.trim() : '',
              keyEvents: typeof raw.keyEvents === 'string' ? raw.keyEvents.trim() : '',
              characters,
              suspenseHook: typeof raw.suspenseHook === 'string' ? raw.suspenseHook.trim() : '',
              userGuidance: typeof raw.userGuidance === 'string' ? raw.userGuidance.trim() : '',
              notes: typeof raw.notes === 'string' ? raw.notes.trim() : '',
              notesUpdatedAt: typeof raw.notes === 'string' && raw.notes.trim() ? new Date().toISOString() : '',
            }
          })

          this.withProjectDb(dbPath, false, (db) => {
            const tx = db.transaction(() => {
              for (const item of items) {
                BlueprintRepository.upsert(item, db)
              }
            })
            tx()
          })
          return textResult({
            upserted: true,
            projectPath,
            count: items.length,
            chapterNumbers: items.map(item => item.chapterNumber),
          })
        }

        case 'pagekin_save_chapter': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const chapterNumber = args.chapterNumber
          if (typeof chapterNumber !== 'number' || !Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
            throw new Error('chapterNumber must be a positive integer.')
          }
          if (typeof args.content !== 'string') {
            throw new Error('content string is required.')
          }
          const content = args.content
          const wordCount = countDraftUnits(content)
          const source = args.source === 'rewrite' ? 'rewrite' : 'write'
          const draftIdArg = args.draftId
          if (draftIdArg !== undefined && (typeof draftIdArg !== 'number' || !Number.isSafeInteger(draftIdArg) || draftIdArg < 1)) {
            throw new Error('draftId must be a positive integer.')
          }
          if (args.createNewVersion !== undefined && typeof args.createNewVersion !== 'boolean') {
            throw new Error('createNewVersion must be a boolean.')
          }
          if (draftIdArg !== undefined && args.createNewVersion) {
            throw new Error('Cannot update a specific draft and create a new version in the same call.')
          }

          // Check the writable version and update it under the same SQLite write lock.
          const saved = this.withProjectDb(dbPath, false, db => db.transaction(() => {
            if (!args.createNewVersion) {
              const row = (draftIdArg !== undefined
                ? db.prepare('SELECT id, chapter_number, status, content_id, version FROM drafts WHERE id = ?').get(draftIdArg)
                : db.prepare("SELECT id, chapter_number, status, content_id, version FROM drafts WHERE chapter_number = ? AND status = 'draft' ORDER BY version DESC, id DESC LIMIT 1").get(chapterNumber)
              ) as { id: number; chapter_number: number; status: string; content_id: number; version: number } | undefined
              if (draftIdArg !== undefined && (!row || row.chapter_number !== chapterNumber)) {
                throw new Error('Draft not found in the requested chapter.')
              }
              if (row) {
                if (isReceiptedDraftStatus(row.status)) throw new Error('DRAFT_FINALIZED_READ_ONLY')
                if (row.status === 'archived') throw new Error('Archived draft is read-only.')
                db.prepare('UPDATE contents SET body = ? WHERE id = ?').run(content, row.content_id)
                db.prepare("UPDATE drafts_all SET word_count = ?, updated_at = datetime('now') WHERE id = ?").run(wordCount, row.id)
                return { draftId: row.id, chapterNumber, version: row.version, mode: 'updated', wordCount }
              }
            }

            const draftId = DraftRepository.create({
              chapterNumber,
              source,
              content,
              wordCount,
            }, db)
            const created = db.prepare('SELECT version FROM drafts WHERE id = ?').get(draftId) as { version: number } | undefined
            return { draftId, chapterNumber, version: created?.version ?? 1, mode: 'created', wordCount }
          }).immediate())

          return textResult({ saved: true, projectPath, ...saved })
        }

        case 'pagekin_list_characters': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const roleFilter = typeof args.role === 'string' && args.role.trim() ? args.role.trim() : null
          const characters = this.withProjectDb(dbPath, true, (db) => {
            const hasIdentity = Boolean(
              db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='character_identity_meta'").get(),
            )
            const whereParts: string[] = []
            const queryParams: unknown[] = []
            if (hasIdentity) whereParts.push('retired = 0')
            if (roleFilter) {
              whereParts.push('role = ?')
              queryParams.push(roleFilter)
            }
            const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''
            const rows = db.prepare(`
              SELECT * FROM characters
              ${whereSql}
              ORDER BY
                CASE role
                  WHEN 'protagonist' THEN 0
                  WHEN 'supporting' THEN 1
                  WHEN 'antagonist' THEN 2
                  WHEN 'minor' THEN 3
                  ELSE 9
                END,
                name ASC
            `).all(...queryParams) as Array<Record<string, unknown>>

            return rows.map((row) => ({
              ...(typeof row.character_id === 'string' ? { characterId: row.character_id } : {}),
              name: String(row.name ?? ''),
              role: normalizeCharacterRole(row.role),
              gender: String(row.gender ?? ''),
              age: String(row.age ?? ''),
              appearance: String(row.appearance ?? ''),
              personality: String(row.personality ?? ''),
              background: String(row.background ?? ''),
              abilities: String(row.abilities ?? ''),
              motivation: String(row.motivation ?? ''),
              relationships: String(row.relationships ?? ''),
              arc: String(row.arc ?? ''),
              notes: String(row.notes ?? ''),
              ...(row.cs_updated_at_chapter !== null && row.cs_updated_at_chapter !== undefined
                ? {
                    currentState: {
                      location: String(row.cs_location ?? ''),
                      powerLevel: String(row.cs_power_level ?? ''),
                      physicalState: String(row.cs_physical_state ?? ''),
                      mentalState: String(row.cs_mental_state ?? ''),
                      keyItems: String(row.cs_key_items ?? ''),
                      recentEvents: String(row.cs_recent_events ?? ''),
                      updatedAtChapter: Number(row.cs_updated_at_chapter),
                    },
                  }
                : {}),
            }))
          })
          return textResult({ projectPath, count: characters.length, characters })
        }

        case 'pagekin_list_blueprints': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const startChapter = typeof args.startChapter === 'number' && Number.isFinite(args.startChapter)
            ? Math.floor(args.startChapter)
            : null
          const endChapter = typeof args.endChapter === 'number' && Number.isFinite(args.endChapter)
            ? Math.floor(args.endChapter)
            : null
          const blueprints = this.withProjectDb(dbPath, true, (db) => {
            const whereParts: string[] = []
            const queryParams: unknown[] = []
            if (startChapter !== null) {
              whereParts.push('chapter_number >= ?')
              queryParams.push(startChapter)
            }
            if (endChapter !== null) {
              whereParts.push('chapter_number <= ?')
              queryParams.push(endChapter)
            }
            const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''
            const rows = db.prepare(`SELECT * FROM blueprints ${whereSql} ORDER BY chapter_number ASC`).all(...queryParams) as Array<Record<string, unknown>>
            return rows.map((row) => {
              let chars: string[] = []
              if (typeof row.characters === 'string') {
                try {
                  const parsed = JSON.parse(row.characters) as unknown
                  if (Array.isArray(parsed)) chars = parsed.filter((item): item is string => typeof item === 'string')
                } catch {
                  chars = []
                }
              }
              return {
                chapterNumber: Number(row.chapter_number),
                title: String(row.title ?? ''),
                role: String(row.role ?? ''),
                purpose: String(row.purpose ?? ''),
                keyEvents: String(row.key_events ?? ''),
                characters: chars,
                suspenseHook: String(row.suspense_hook ?? ''),
                userGuidance: String(row.user_guidance ?? ''),
                notes: String(row.notes ?? ''),
              }
            })
          })
          return textResult({ projectPath, count: blueprints.length, blueprints })
        }

        case 'pagekin_get_plot_tree': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const sources = this.withProjectDb(dbPath, true, db => db.transaction(() => PlotTreeRepository.read(db))())
          const { snapshot } = sources
          const status = snapshot
            ? snapshot.sourceRevision === sources.sourceRevision ? 'current' : 'stale'
            : sources.storedSnapshotInvalid ? 'invalid' : 'missing'
          return textResult({ projectPath, status, snapshot })
        }

        case 'pagekin_list_foreshadowing': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const threads = this.withProjectDb(dbPath, true, db => db.transaction(() => NarrativeThreadRepository.list(db))())
          return textResult({ projectPath, count: threads.length, threads })
        }

        case 'pagekin_get_knowledge_status': {
          const { projectPath, dbPath, canonicalDir } = this.resolveValidatedProject(args.projectPath)
          const config = this.loadConfig()
          const models = this.loadModels()
          const embConfig = this.resolveEmbeddingConfig()
          const embeddingConfigured = Boolean(embConfig && embConfig.model.baseUrl.trim() && hasRequiredApiKey(embConfig.model))
          const rerank = resolveRerankConfig({
            defaultRerankModelId: config.defaultRerankModelId,
            models,
            embedding: embConfig?.model ?? null,
          })
          const rerankProfile = config.defaultRerankModelId
            ? models.find(candidate => candidate.id === config.defaultRerankModelId)
            : undefined
          const finalizedChapters = this.readFinalizedKnowledgeDocumentChapters(dbPath)
          const { getStoredKnowledgeIndexStats, listStoredKnowledgeDocuments } = await import('../services/generation-knowledge-source')
          const [indexStats, docs] = await Promise.all([
            getStoredKnowledgeIndexStats(canonicalDir),
            listStoredKnowledgeDocuments(canonicalDir),
          ])
          const finalizedChapterCount = docs.filter(doc => finalizedChapters.has(doc.id)).length
          const importedCount = docs.length - finalizedChapterCount
          return textResult({
            projectPath,
            storageState: indexStats.storageState,
            documentCount: indexStats.documentCount,
            importedCount,
            finalizedChapterCount,
            totalChunks: indexStats.totalChunks,
            vectorDimension: indexStats.vectorDimension,
            hasVectors: indexStats.hasVectors,
            vectorlessCount: indexStats.vectorlessCount,
            keywordSearchReady: indexStats.totalChunks > 0,
            semanticSearchReady: indexStats.hasVectors && indexStats.vectorlessCount === 0 && embeddingConfigured,
            embeddingConfigured,
            embeddingModel: embConfig ? redactModel(embConfig.profile, config) : null,
            rerankConfigured: rerank.kind !== 'none',
            rerankModel: rerankProfile ? redactModel(rerankProfile, config) : null,
          })
        }

        case 'pagekin_list_knowledge_documents': {
          const { projectPath, dbPath, canonicalDir } = this.resolveValidatedProject(args.projectPath)
          const sourceFilter = args.source === 'imported' || args.source === 'chapters' ? args.source : 'all'
          const finalizedChapters = this.readFinalizedKnowledgeDocumentChapters(dbPath)
          const { listStoredKnowledgeDocuments } = await import('../services/generation-knowledge-source')
          const rawDocuments = await listStoredKnowledgeDocuments(canonicalDir)
          const enriched = rawDocuments.map(doc => {
            const finalizedChapter = finalizedChapters.get(doc.id)
            return {
              ...doc,
              source: finalizedChapter !== undefined ? ('finalized-chapter' as const) : ('imported' as const),
              ...(finalizedChapter !== undefined ? { finalizedChapter } : {}),
            }
          })
          const documents = sourceFilter === 'imported'
            ? enriched.filter(doc => doc.source === 'imported')
            : sourceFilter === 'chapters'
              ? enriched.filter(doc => doc.source === 'finalized-chapter').sort((a, b) => (a.finalizedChapter ?? 0) - (b.finalizedChapter ?? 0))
              : enriched
          return textResult({ projectPath, count: documents.length, documents })
        }

        case 'pagekin_read_knowledge_document': {
          const docId = typeof args.docId === 'string' && args.docId.trim() ? args.docId.trim() : undefined
          const fileName = typeof args.fileName === 'string' && args.fileName.trim() ? args.fileName.trim() : undefined
          if (!docId && !fileName) {
            throw new Error('Either docId or fileName is required.')
          }
          const { projectPath, dbPath, canonicalDir } = this.resolveValidatedProject(args.projectPath)
          const finalizedChapters = this.readFinalizedKnowledgeDocumentChapters(dbPath)
          const { readStoredKnowledgeDocument } = await import('../services/generation-knowledge-source')
          const result = await readStoredKnowledgeDocument(canonicalDir, { docId, fileName })
          if (!result.found || !result.docId) {
            return textResult({ found: false, projectPath, docId, fileName })
          }
          const finalizedChapter = finalizedChapters.get(result.docId)
          return textResult({
            ...result,
            projectPath,
            source: finalizedChapter !== undefined ? 'finalized-chapter' : 'imported',
            ...(finalizedChapter !== undefined ? { finalizedChapter } : {}),
            wordCount: countDraftUnits(result.content ?? ''),
          })
        }

        case 'pagekin_search_knowledge': {
          const query = typeof args.query === 'string' ? args.query.trim() : ''
          if (!query) throw new Error('query must be a non-empty string.')
          const { topK } = args
          if (topK !== undefined && (typeof topK !== 'number' || !Number.isSafeInteger(topK) || topK < 1 || topK > 100)) {
            throw new Error('topK must be an integer from 1 to 100.')
          }
          const mode = args.mode === 'fts' || args.mode === 'hybrid' ? args.mode : 'auto'
          const includeReference = typeof args.includeReference === 'boolean' ? args.includeReference : true
          const { projectPath, canonicalDir } = this.resolveValidatedProject(args.projectPath)
          const { getStoredKnowledgeIndexStats, searchStoredKnowledge } = await import('../services/generation-knowledge-source')

          let queryVector: number[] | undefined
          let embeddingSpace: { modelFingerprint: string; distanceMetric: string } | undefined
          if (mode !== 'fts') {
            const embConfig = this.resolveEmbeddingConfig()
            if (embConfig && embConfig.model.baseUrl.trim() && hasRequiredApiKey(embConfig.model)) {
              const indexStats = await getStoredKnowledgeIndexStats(canonicalDir)
              const modelFingerprint = `${embConfig.protocol}|${embConfig.model.baseUrl.trim().replace(/\/+$/, '')}|${embConfig.model.modelName.trim() || 'default'}`
              if (indexStats.hasVectors && indexStats.activeModelFingerprint === modelFingerprint) {
                try {
                  const { generateEmbeddings } = await import('../embedding')
                  const [vec] = await this.withConfiguredProxy(() => generateEmbeddings(
                    [query],
                    embConfig.protocol,
                    embConfig.model,
                    embConfig.model.embeddingOptions?.batchSize,
                  ))
                  if (vec && vec.length > 0) {
                    queryVector = vec
                    embeddingSpace = { modelFingerprint, distanceMetric: 'l2' }
                  }
                } catch {
                  // Embedding 请求失败时自动回退至本地 BM25 全文检索。
                }
              }
            }
          }

          let modeUsed: 'vector' | 'fts' = queryVector ? 'vector' : 'fts'
          let results
          try {
            results = await searchStoredKnowledge({
              projectStorageRoot: canonicalDir,
              query,
              topK,
              includeReference,
              ...(queryVector && embeddingSpace ? { queryVector, embeddingSpace } : {}),
            })
          } catch (error) {
            if (queryVector && error instanceof Error && error.message === 'GENERATION_KNOWLEDGE_SPACE_NOT_MATCHED') {
              modeUsed = 'fts'
              results = await searchStoredKnowledge({ projectStorageRoot: canonicalDir, query, topK, includeReference })
            } else {
              throw error
            }
          }
          return textResult({ projectPath, query, modeUsed, count: results.length, results })
        }

        case 'pagekin_import_knowledge_document': {
          const rawFileName = typeof args.fileName === 'string' ? args.fileName.trim() : ''
          if (!rawFileName || /[\\/\0]/u.test(rawFileName) || rawFileName === '.' || rawFileName === '..') {
            throw new Error('fileName must be a non-empty file name without path separators.')
          }
          const content = typeof args.content === 'string' ? args.content : ''
          if (!content.trim()) throw new Error('content must be a non-empty string.')
          const skipEmbedding = Boolean(args.skipEmbedding)
          const { projectPath } = this.resolveValidatedProject(args.projectPath)
          await this.ensureProjectDataAdmitted(projectPath)
          const embConfig = this.resolveEmbeddingConfig()
          const protocol = embConfig?.protocol ?? 'openai'
          const model: EmbeddingModel = embConfig?.model ?? { provider: '', baseUrl: '', apiKey: '' }
          const { importText } = await import('../knowledge-base')
          const result = await this.withConfiguredProxy(() => importText(
            content,
            rawFileName,
            projectPath,
            protocol,
            model,
            skipEmbedding ? { mode: 'fts-only' } : undefined,
          ))
          if (!result.success) {
            return textResult({ imported: false, projectPath, fileName: rawFileName, error: result.error ?? 'Could not import knowledge base document.' }, true)
          }
          return textResult({
            imported: true,
            projectPath,
            docId: result.docId,
            fileName: rawFileName,
            chunkCount: result.chunkCount ?? 0,
            skipEmbedding,
          })
        }

        case 'pagekin_update_knowledge_document': {
          const docId = typeof args.docId === 'string' ? args.docId.trim() : ''
          if (!docId) throw new Error('docId is required.')
          const content = typeof args.content === 'string' ? args.content : ''
          if (!content.trim()) throw new Error('content must be a non-empty string.')
          const reindex = args.reindex !== false
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const finalizedChapters = this.readFinalizedKnowledgeDocumentChapters(dbPath)
          if (finalizedChapters.has(docId)) {
            throw new Error('FINALIZED_CHAPTER_KB_READ_ONLY')
          }
          await this.ensureProjectDataAdmitted(projectPath)
          const { readDocumentCopy, saveDocumentCopy, reindexDocumentCopy } = await import('../knowledge-base')
          const existing = await readDocumentCopy(docId, projectPath)
          if (!existing.available || !existing.contentHash) {
            throw new Error('KNOWLEDGE_BASE_COPY_UNAVAILABLE')
          }
          const saved = await saveDocumentCopy(docId, content, existing.contentHash, projectPath)
          if (!saved.success) {
            throw new Error(saved.error ?? 'Could not save knowledge base document copy.')
          }
          let chunkCount: number | undefined
          if (reindex) {
            const reindexed = await reindexDocumentCopy(docId, projectPath)
            if (!reindexed.success) {
              throw new Error(reindexed.error ?? 'Could not reindex knowledge base document copy.')
            }
            chunkCount = reindexed.chunkCount
          }
          return textResult({
            updated: true,
            reindexed: reindex,
            projectPath,
            docId,
            ...(chunkCount !== undefined ? { chunkCount } : {}),
            wordCount: countDraftUnits(content),
          })
        }

        case 'pagekin_delete_knowledge_document': {
          const docId = typeof args.docId === 'string' ? args.docId.trim() : ''
          if (!docId) throw new Error('docId is required.')
          const { projectPath, dbPath, canonicalDir } = this.resolveValidatedProject(args.projectPath)
          const finalizedChapters = this.readFinalizedKnowledgeDocumentChapters(dbPath)
          if (finalizedChapters.has(docId)) {
            throw new Error('FINALIZED_CHAPTER_KB_READ_ONLY')
          }
          const { listStoredKnowledgeDocuments } = await import('../services/generation-knowledge-source')
          const existing = (await listStoredKnowledgeDocuments(canonicalDir)).find(doc => doc.id === docId)
          if (!existing) {
            return textResult({ deleted: false, found: false, projectPath, docId })
          }
          await this.ensureProjectDataAdmitted(projectPath)
          const { removeDocument } = await import('../knowledge-base')
          const deleted = await removeDocument(docId, projectPath)
          if (!deleted) {
            throw new Error('Could not delete knowledge base document.')
          }
          return textResult({ deleted: true, found: true, projectPath, docId, fileName: existing.fileName })
        }

        case 'pagekin_backfill_knowledge_vectors': {
          const { projectPath } = this.resolveValidatedProject(args.projectPath)
          const config = this.loadConfig()
          const embConfig = this.resolveEmbeddingConfig()
          if (!embConfig || !embConfig.model.baseUrl.trim() || !hasRequiredApiKey(embConfig.model)) {
            return textResult({
              success: false,
              projectPath,
              processed: 0,
              failed: 0,
              error: 'EMBEDDING_MODEL_NOT_CONFIGURED',
              hint: 'Local keyword search (FTS) already works without an embedding model. Configure an embedding model in Settings to build semantic vectors, or pass defaultEmbeddingModelId: null to pagekin_update_settings to disable vector prompts.',
            }, true)
          }
          await this.ensureProjectDataAdmitted(projectPath)
          const { backfillVectors } = await import('../knowledge-base')
          const result = await this.withConfiguredProxy(() => backfillVectors(
            projectPath,
            embConfig.protocol,
            embConfig.model,
          ))
          return textResult({
            ...result,
            projectPath,
            embeddingModel: redactModel(embConfig.profile, config),
          }, !result.success)
        }

        case 'pagekin_list_chapters': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const statusFilter = typeof args.status === 'string' && args.status.trim() ? args.status.trim() : null
          const chapters = this.withProjectDb(dbPath, true, (db) => {
            const whereSql = statusFilter ? 'WHERE drafts.status = ?' : ''
            const rows = db.prepare(`
              SELECT drafts.id, drafts.chapter_number, drafts.version, drafts.status,
                     drafts.word_count, drafts.created_at, drafts.updated_at,
                     blueprints.title AS blueprint_title
              FROM drafts
              LEFT JOIN blueprints ON blueprints.chapter_number = drafts.chapter_number
              ${whereSql}
              ORDER BY drafts.chapter_number ASC, drafts.version DESC, drafts.id DESC
            `).all(...(statusFilter ? [statusFilter] : [])) as Array<Record<string, unknown>>
            return rows.map(row => ({
              draftId: Number(row.id),
              chapterNumber: Number(row.chapter_number),
              title: String(row.blueprint_title ?? ''),
              version: Number(row.version),
              status: String(row.status),
              wordCount: Number(row.word_count ?? 0),
              updatedAt: String(row.updated_at ?? ''),
            }))
          })
          return textResult({ projectPath, count: chapters.length, chapters })
        }

        case 'pagekin_list_chapter_versions': {
          const { chapterNumber } = args
          if (typeof chapterNumber !== 'number' || !Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
            throw new Error('chapterNumber must be a positive integer.')
          }
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const drafts = this.withProjectDb(dbPath, true, db => db.transaction(() => DraftRepository.listByChapter(chapterNumber, db))())
          const versions = drafts.map(draft => ({
            draftId: draft.id,
            version: draft.version,
            status: draft.status,
            source: draft.source,
            wordCount: draft.wordCount,
            createdAt: draft.createdAt,
            updatedAt: draft.updatedAt,
            dependenciesStale: draft.dependenciesStale,
          }))
          return textResult({ projectPath, chapterNumber, count: versions.length, versions })
        }

        case 'pagekin_read_chapter': {
          const { projectPath, dbPath } = this.resolveValidatedProject(args.projectPath)
          const draftId = typeof args.draftId === 'number' && Number.isSafeInteger(args.draftId) ? args.draftId : null
          const chapterNumber = typeof args.chapterNumber === 'number' && Number.isSafeInteger(args.chapterNumber) ? args.chapterNumber : null
          if (draftId === null && chapterNumber === null) {
            throw new Error('Either chapterNumber or draftId is required.')
          }
          const chapter = this.withProjectDb(dbPath, true, (db) => {
            const row = draftId !== null
              ? db.prepare(`
                  SELECT drafts.id, drafts.chapter_number, drafts.version, drafts.status, drafts.word_count,
                         drafts.updated_at, contents.body, blueprints.title AS blueprint_title
                  FROM drafts
                  JOIN contents ON contents.id = drafts.content_id
                  LEFT JOIN blueprints ON blueprints.chapter_number = drafts.chapter_number
                  WHERE drafts.id = ?
                `).get(draftId) as Record<string, unknown> | undefined
              : db.prepare(`
                  SELECT drafts.id, drafts.chapter_number, drafts.version, drafts.status, drafts.word_count,
                         drafts.updated_at, contents.body, blueprints.title AS blueprint_title
                  FROM drafts
                  JOIN contents ON contents.id = drafts.content_id
                  LEFT JOIN blueprints ON blueprints.chapter_number = drafts.chapter_number
                  WHERE drafts.chapter_number = ?
                  ORDER BY CASE drafts.status WHEN 'finalized' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END,
                           drafts.version DESC, drafts.id DESC
                  LIMIT 1
                `).get(chapterNumber) as Record<string, unknown> | undefined
            if (!row) return null
            return {
              draftId: Number(row.id),
              chapterNumber: Number(row.chapter_number),
              title: String(row.blueprint_title ?? ''),
              version: Number(row.version),
              status: String(row.status),
              wordCount: Number(row.word_count ?? 0),
              updatedAt: String(row.updated_at ?? ''),
              content: String(row.body ?? ''),
            }
          })
          if (!chapter) return textResult({ found: false, projectPath, chapterNumber, draftId })
          return textResult({ found: true, projectPath, chapter })
        }

        default:
          return textResult(`Unknown tool: ${name}`, true)
      }
    } catch (error) {
      return textResult(error instanceof Error ? error.message : String(error), true)
    }
  }
}
