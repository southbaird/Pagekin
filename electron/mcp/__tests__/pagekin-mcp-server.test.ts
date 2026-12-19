import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type BetterSqlite3 from 'better-sqlite3'

import { PagekinMCPServerCore } from '../pagekin-mcp-core'
import { readProtocolUsage } from '../../services/protocol-usage'
import { openLanceDatabase } from '../../lance-database'
import { CharacterRosterRepository } from '../../repositories/character-roster-repository'
import { DraftRepository } from '../../repositories/draft-repository'
import { NarrativeThreadRepository } from '../../repositories/narrative-thread-repository'
import { PlotTreeRepository } from '../../repositories/plot-tree-repository'
import { initializeLegacyBaselineSchema } from '../../migrations/baseline-schema'
import { CURRENT_DESKTOP_SCHEMA_VERSION, getDesktopMigrationRegistry } from '../../migrations/desktop-registry'
import { migrateSchema } from '../../migrations/runner'
import { SqliteSchemaAdapter } from '../../migrations/sqlite-schema-adapter'
import { CANONICAL_PROJECT_DATABASE, CANONICAL_PROJECT_DIRECTORY, createCanonicalProjectManifest } from '../../../src/shared/project-format'
import { PAGEKIN_BUILTIN_MCP_TOOLS } from '../../../src/shared/mcp-config'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as typeof BetterSqlite3

let rootDir = ''
let dataRoot = ''
let projectPath = ''
let core: PagekinMCPServerCore

function createTestProject(dir: string): void {
  const canonicalDir = path.join(dir, CANONICAL_PROJECT_DIRECTORY)
  fs.mkdirSync(canonicalDir, { recursive: true })
  const manifest = createCanonicalProjectManifest({
    projectId: '11111111-1111-4111-8111-111111111111',
    createdAt: '2026-11-27T00:00:00.000Z',
  })
  fs.writeFileSync(path.join(canonicalDir, 'project.json'), JSON.stringify(manifest, null, 2), 'utf8')

  const dbPath = path.join(canonicalDir, CANONICAL_PROJECT_DATABASE)
  const db = new Database(dbPath)
  try {
    db.pragma('foreign_keys = ON')
    db.transaction(() => initializeLegacyBaselineSchema(db))()
    migrateSchema(new SqliteSchemaAdapter(db), getDesktopMigrationRegistry(), CURRENT_DESKTOP_SCHEMA_VERSION)

    db.prepare(`
      INSERT OR REPLACE INTO project_core (id, project_name, genre, total_chapters, words_per_chapter, writing_language, core_outline, world_setting)
      VALUES ('main', ?, ?, ?, ?, ?, ?, ?)
    `).run('潮汐之塔', '奇幻', 60, 3200, 'zh-CN', '旧港灯塔守望者追寻失落海图。', '海洋以潮汐纪年。')

    db.prepare(`
      INSERT INTO characters (name, role, gender, age, personality, background)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('林岚', 'protagonist', '女', '24', '沉着冷静', '旧港守塔人后裔')

    db.prepare(`
      INSERT INTO blueprints (chapter_number, title, role, purpose, key_events, characters, suspense_hook)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(1, '潮声初起', '开篇', '引入旧港与神秘来信', '林岚收到失踪父亲的铜钥', JSON.stringify(['林岚']), '钥匙背面刻着禁海坐标')

    DraftRepository.create({
      chapterNumber: 1,
      source: 'write',
      content: '第一章 潮声初起\n\n夜雾压低了海面，灯塔顶层的铜铃轻轻一震。',
      wordCount: 28,
    }, db)
  } finally {
    db.close()
  }
}

async function callToolJson(name: string, args: Record<string, unknown> = {}) {
  const response = await core.handleRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  expect(response?.error).toBeUndefined()
  const result = response?.result as { content: Array<{ text: string }>; isError?: boolean }
  expect(result.isError, result.content[0]?.text).toBeUndefined()
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'pagekin-mcp-core-'))
  dataRoot = path.join(rootDir, 'app-data')
  projectPath = path.join(rootDir, 'book-tide')
  fs.mkdirSync(dataRoot, { recursive: true })
  createTestProject(projectPath)

  fs.writeFileSync(path.join(dataRoot, 'config.json'), JSON.stringify({
    theme: 'light',
    locale: 'zh-CN',
    defaultModelId: 'model-api-1',
    stageModelIds: { drafting: 'model-api-2' },
    editorFontSize: 16,
    editorFontFamily: 'Noto Serif SC',
    autoSaveInterval: 30,
  }, null, 2), 'utf8')

  fs.writeFileSync(path.join(dataRoot, 'models.json'), JSON.stringify([
    {
      id: 'model-api-1',
      name: 'DeepSeek 主力',
      provider: 'deepseek',
      protocol: 'openai',
      modelName: 'deepseek-chat',
      apiKey: 'sk-SUPER-SECRET-SHOULD-NEVER-LEAK',
      baseUrl: 'https://api.deepseek.com',
      temperature: 0.7,
      maxTokens: 8192,
      purposes: ['generation', 'refinement'],
    },
    {
      id: 'model-api-2',
      name: 'Local',
      provider: 'ollama',
      protocol: 'openai',
      modelName: 'default',
      apiKey: '',
      baseUrl: 'http://localhost:11434/v1?token=HIDDEN_VAL',
      temperature: 0.7,
      maxTokens: 16384,
      purposes: ['generation', 'refinement', 'summary'],
    },
  ], null, 2), 'utf8')

  fs.writeFileSync(path.join(dataRoot, 'recent-projects.json'), JSON.stringify([
    { id: 'proj-mcp-1', name: '潮汐之塔', path: projectPath, updatedAt: '2026-11-27T00:00:00.000Z' },
  ], null, 2), 'utf8')

  core = new PagekinMCPServerCore({ dataRoot })
})

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true })
})

describe('Pagekin built-in MCP server core', () => {
  it('logs real operations once without retaining arguments, resource paths or unknown names', async () => {
    await core.handleRequest({ id: 1, method: 'initialize', params: {} })
    await core.handleRequest({ id: 2, method: 'tools/list' })
    expect(readProtocolUsage(dataRoot, { period: 'all' }).entries).toHaveLength(0)
    await callToolJson('pagekin_list_projects', { privateText: 'PRIVATE_FIXTURE_TEXT' })
    await core.handleRequest({ id: 3, method: 'tools/call', params: { name: 'PRIVATE_FIXTURE_TOOL' } })
    await core.handleRequest({ id: 4, method: 'resources/read', params: { uri: 'pagekin://PRIVATE_FIXTURE_RESOURCE' } })
    const report = readProtocolUsage(dataRoot, { period: 'all' })
    expect(report.totals['mcp-server']).toEqual({ success: 1, failure: 2, cancelled: 0 })
    expect(report.entries.map(row => row.operation)).toEqual(['resources/read', 'tools/call', 'pagekin_list_projects'])
    expect(JSON.stringify(report)).not.toContain('PRIVATE_FIXTURE')
  })
  it('completes initialize and exposes tools, resources, and writing-skill prompts', async () => {
    const init = await core.handleRequest({ id: 1, method: 'initialize', params: {} })
    expect(init?.result).toMatchObject({
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'pagekin' },
    })

    const negotiated = await core.handleRequest({ id: 11, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    expect(negotiated?.result).toMatchObject({ protocolVersion: '2025-06-18' })

    const toolsRes = await core.handleRequest({ id: 2, method: 'tools/list' })
    const tools = (toolsRes?.result as { tools: Array<{ name: string }> }).tools
    expect(tools.map(tool => tool.name)).toEqual(PAGEKIN_BUILTIN_MCP_TOOLS.map(tool => tool.name))
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      'pagekin_get_plot_tree', 'pagekin_list_foreshadowing',
      'pagekin_get_knowledge_status', 'pagekin_list_knowledge_documents', 'pagekin_read_knowledge_document',
      'pagekin_search_knowledge', 'pagekin_import_knowledge_document', 'pagekin_update_knowledge_document',
      'pagekin_delete_knowledge_document', 'pagekin_backfill_knowledge_vectors',
      'pagekin_list_chapter_versions',
    ]))
    expect(tools.some(t => t.name === 'pagekin_get_settings')).toBe(true)
    expect(tools.some(t => t.name === 'pagekin_bind_project_skill')).toBe(true)
    expect(tools.some(t => t.name === 'pagekin_upsert_characters')).toBe(true)
    expect(tools.some(t => t.name === 'pagekin_upsert_blueprints')).toBe(true)
    expect(tools.some(t => t.name === 'pagekin_save_chapter')).toBe(true)

    const resourcesRes = await core.handleRequest({ id: 3, method: 'resources/list' })
    const resources = (resourcesRes?.result as { resources: Array<{ uri: string }> }).resources
    expect(resources.map(r => r.uri)).toEqual([
      'pagekin://settings',
      'pagekin://models',
      'pagekin://skills',
      'pagekin://projects',
    ])

    const promptsRes = await core.handleRequest({ id: 4, method: 'prompts/list' })
    const prompts = (promptsRes?.result as { prompts: Array<{ name: string }> }).prompts
    expect(prompts.some(p => p.name === 'skill:builtin:long-form-continuity')).toBe(true)

    const promptGet = await core.handleRequest({
      id: 5,
      method: 'prompts/get',
      params: { name: 'skill:builtin:long-form-continuity', arguments: { writingLanguage: 'zh-CN' } },
    })
    expect(JSON.stringify(promptGet?.result)).toContain('作者已经确认的事实')
  })

  it('reads/updates settings, redacts API keys & URL credentials, and saves custom prompts', async () => {
    const modelsPayload = await callToolJson('pagekin_list_models')
    expect(JSON.stringify(modelsPayload)).not.toContain('sk-SUPER-SECRET-SHOULD-NEVER-LEAK')
    expect(JSON.stringify(modelsPayload)).not.toContain('HIDDEN_VAL')
    const models = modelsPayload.models as Array<Record<string, unknown>>
    expect(models[0]).toMatchObject({ id: 'model-api-1', hasApiKey: true, isDefaultGeneration: true })
    expect(models[1]).toMatchObject({ id: 'model-api-2', assignedStages: ['drafting'] })

    const updated = await callToolJson('pagekin_update_settings', {
      defaultModelId: 'model-api-2',
      stageModelIds: { review: 'model-api-1' },
      editorFontSize: 18,
    })
    expect(updated.settings).toMatchObject({
      defaultModelId: 'model-api-2',
      stageModelIds: { drafting: 'model-api-2', review: 'model-api-1' },
      editorFontSize: 18,
    })

    await callToolJson('pagekin_save_prompt', {
      key: 'chapter-draft-custom',
      writingLanguage: 'zh-CN',
      name: '冷峻写实风',
      systemPrompt: '保持克制与留白。',
      userPrompt: '按蓝图写正文。',
    })
    const promptList = await callToolJson('pagekin_list_prompts')
    expect(promptList.count).toBe(1)
    const promptRead = await callToolJson('pagekin_get_prompt', { key: 'chapter-draft-custom', writingLanguage: 'zh-CN' })
    expect(promptRead.template).toMatchObject({ key: 'chapter-draft-custom', systemPrompt: '保持克制与留白。' })
  })

  it('installs user writing skills and links stage bindings with novel projects', async () => {
    const skillMd = [
      '---',
      'name: maritime-noir',
      'display_name: 海港悬疑文风',
      'description: 强化潮湿感官细节与潜台词对话',
      'version: 1.0.0',
      'language: zh-CN',
      'stage: drafting',
      '---',
      '多用潮汐、雾笛与咸湿海风衬托人物心理，避免直白心理剖析。',
    ].join('\n')

    const installed = await callToolJson('pagekin_install_skill', { markdownContent: skillMd })
    expect(installed).toMatchObject({ installed: true, skillId: 'user:maritime-noir', suggestedStage: 'drafting' })

    const bound = await callToolJson('pagekin_bind_project_skill', {
      projectPath,
      stage: 'drafting',
      skillId: 'user:maritime-noir',
    })
    expect(bound.bindings).toEqual({ drafting: 'user:maritime-noir' })

    const skillDetail = await callToolJson('pagekin_get_skill', { skillId: 'user:maritime-noir' })
    expect(skillDetail.content).toContain('雾笛与咸湿海风')

    const listed = await callToolJson('pagekin_list_skills', { projectPath })
    expect(listed.projectBindings).toEqual({ drafting: 'user:maritime-noir' })
  })

  it('reads and updates novel setup, characters, blueprints, and chapter prose', async () => {
    const projects = await callToolJson('pagekin_list_projects')
    expect(projects.count).toBe(1)

    const coreBefore = await callToolJson('pagekin_get_project_core', { projectPath })
    expect(coreBefore.core).toMatchObject({ projectName: '潮汐之塔', genre: '奇幻' })

    const coreAfter = await callToolJson('pagekin_update_project_core', {
      projectPath,
      updates: { globalGuidance: '每章结尾保留半步悬念。', wordsPerChapter: 3500 },
    })
    expect(coreAfter.core).toMatchObject({ globalGuidance: '每章结尾保留半步悬念。', wordsPerChapter: 3500 })

    const chars = await callToolJson('pagekin_list_characters', { projectPath })
    expect(chars.characters).toEqual([expect.objectContaining({ name: '林岚', role: 'protagonist' })])

    const blueprints = await callToolJson('pagekin_list_blueprints', { projectPath, startChapter: 1, endChapter: 1 })
    expect(blueprints.blueprints).toEqual([expect.objectContaining({ chapterNumber: 1, title: '潮声初起' })])

    const chapters = await callToolJson('pagekin_list_chapters', { projectPath })
    expect(chapters.count).toBe(1)

    const chapter = await callToolJson('pagekin_read_chapter', { projectPath, chapterNumber: 1 })
    expect(chapter.chapter).toMatchObject({ chapterNumber: 1, status: 'draft' })
    expect((chapter.chapter as { content: string }).content).toContain('灯塔顶层的铜铃轻轻一震')
  })

  it('reads the saved story timeline and foreshadowing plans from the project', async () => {
    expect(await callToolJson('pagekin_get_plot_tree')).toMatchObject({ projectPath, status: 'missing', snapshot: null })
    const db = new Database(path.join(projectPath, CANONICAL_PROJECT_DIRECTORY, CANONICAL_PROJECT_DATABASE))
    try {
      const plan = NarrativeThreadRepository.createPlan({
        title: '铜钥的来历', type: 'mystery', targetStartChapter: 1, targetEndChapter: 6, authorIntent: '在灯塔重启时揭示钥匙的用途。',
      }, db)
      NarrativeThreadRepository.setAssignment({
        planId: plan.id, chapterNumber: 3, writingChapter: 1, kind: 'advance', note: '展示旧港标记。',
      }, db)
      const sources = PlotTreeRepository.read(db)
      const snapshot = PlotTreeRepository.save({
        version: 1,
        writingLanguage: 'zh-CN',
        generatedAt: '2026-11-27T00:00:00.000Z',
        sourceRevision: sources.sourceRevision,
        tracks: [{
          id: 'main', title: '寻找海图', role: 'main', startChapter: 1, endChapter: 1, summary: '林岚追查旧港。',
          events: [{ status: 'planned', chapterNumber: 1, summary: '林岚收到铜钥。', sources: [{ type: 'blueprint', chapterNumber: 1 }] }],
        }],
      }, sources.sourceRevision, db)

      expect(await callToolJson('pagekin_get_plot_tree', { projectPath })).toMatchObject({ status: 'current', snapshot })
      expect(await callToolJson('pagekin_list_foreshadowing', { projectPath })).toMatchObject({
        count: 1,
        threads: [{
          id: plan.id, title: '铜钥的来历', status: 'planned', targetEndChapter: 6,
          assignments: [{ chapterNumber: 3, kind: 'advance', note: '展示旧港标记。' }],
        }],
      })
      db.prepare("UPDATE blueprints SET key_events = '林岚收到海图' WHERE chapter_number = 1").run()
      expect(await callToolJson('pagekin_get_plot_tree', { projectPath })).toMatchObject({ status: 'stale', snapshot })
    } finally {
      db.close()
    }
  })

  it('lists and searches existing knowledge passages including references', async () => {
    const indexPath = path.join(projectPath, CANONICAL_PROJECT_DIRECTORY, 'lancedb')
    expect(await callToolJson('pagekin_list_knowledge_documents', { projectPath })).toMatchObject({ count: 0, documents: [] })
    expect(await callToolJson('pagekin_search_knowledge', { projectPath, query: '海岬' })).toMatchObject({ count: 0, results: [] })
    expect(fs.existsSync(indexPath)).toBe(false)

    const db = await openLanceDatabase(indexPath)
    const reference = { id: 'doc-port', fileName: '旧港地志.txt', importedAt: '2026-11-27', chunkCount: 1, filePath: 'private-source-path', corpusKind: 'reference' }
    const documentTable = await db.createTable('documents', [reference])
    const chunksTable = await db.createTable('chunks', [{
      id: 'chunk-port', docId: reference.id, fileName: reference.fileName, text: '海岬尽头的铜铃用来报告潮汐。',
      chunkIndex: 0, totalChunks: 1, importedAt: reference.importedAt, corpusKind: reference.corpusKind,
    }])
    try {
      const before = [await documentTable.version(), await chunksTable.version()]
      const catalog = await callToolJson('pagekin_list_knowledge_documents', { projectPath })
      expect(catalog).toMatchObject({
        count: 1, documents: [{ id: reference.id, fileName: reference.fileName, corpusKind: 'reference', chunkCount: 1 }],
      })
      expect(JSON.stringify(catalog)).not.toContain(reference.filePath)
      expect(await callToolJson('pagekin_search_knowledge', { projectPath, query: '海岬', topK: 1 })).toMatchObject({
        count: 1, results: [{ chunkId: 'chunk-port', documentId: reference.id, corpusKind: 'reference', text: '海岬尽头的铜铃用来报告潮汐。' }],
      })
      expect(await callToolJson('pagekin_search_knowledge', { projectPath, query: '？' })).toMatchObject({ count: 0, results: [] })
      await documentTable.checkoutLatest()
      await chunksTable.checkoutLatest()
      expect([await documentTable.version(), await chunksTable.version()]).toEqual(before)
    } finally {
      chunksTable.close()
      documentTable.close()
      db.close()
    }
  })

  it('controls knowledge base lifecycle via MCP: status, import, read, search, update/reindex, finalized guard, delete, and vector backfill', async () => {
    const kbProject = path.join(rootDir, 'book-kb-mcp')
    const kbCanonicalDir = path.join(kbProject, CANONICAL_PROJECT_DIRECTORY)
    fs.mkdirSync(kbCanonicalDir, { recursive: true })
    fs.writeFileSync(
      path.join(kbCanonicalDir, 'project.json'),
      JSON.stringify(createCanonicalProjectManifest({
        projectId: '33333333-3333-4333-8333-333333333333',
        createdAt: '2026-11-27T00:00:00.000Z',
      }), null, 2),
      'utf8',
    )
    const kbInitDb = new Database(path.join(kbCanonicalDir, CANONICAL_PROJECT_DATABASE))
    try {
      kbInitDb.pragma('foreign_keys = ON')
      kbInitDb.transaction(() => initializeLegacyBaselineSchema(kbInitDb))()
      migrateSchema(new SqliteSchemaAdapter(kbInitDb), getDesktopMigrationRegistry(), CURRENT_DESKTOP_SCHEMA_VERSION)
      DraftRepository.create({
        chapterNumber: 1,
        source: 'write',
        content: '夜雾压低了海面，灯塔顶层的铜铃轻轻一震。',
        wordCount: 20,
      }, kbInitDb)
    } finally {
      kbInitDb.close()
    }
    const indexPath = path.join(kbProject, CANONICAL_PROJECT_DIRECTORY, 'lancedb')

    // 1. Inspect status on empty KB without creating lancedb/
    const emptyStatus = await callToolJson('pagekin_get_knowledge_status', { projectPath: kbProject })
    expect(emptyStatus).toMatchObject({
      projectPath: kbProject,
      documentCount: 0,
      importedCount: 0,
      finalizedChapterCount: 0,
      totalChunks: 0,
      vectorDimension: 0,
      hasVectors: false,
      vectorlessCount: 0,
      keywordSearchReady: false,
      semanticSearchReady: false,
      embeddingConfigured: false,
    })
    expect(fs.existsSync(indexPath)).toBe(false)

    // 2. Import two knowledge documents (zero embedding model required; FTS-only)
    const imported1 = await callToolJson('pagekin_import_knowledge_document', {
      projectPath: kbProject,
      fileName: '01_主权典当宪章.md',
      content: '主权典当行实行双向等价契约，任何违约者都会失去安全区庇护。',
      skipEmbedding: true,
    })
    expect(imported1).toMatchObject({ imported: true, fileName: '01_主权典当宪章.md', chunkCount: 1 })
    const docId1 = String(imported1.docId)

    const imported2 = await callToolJson('pagekin_import_knowledge_document', {
      projectPath: kbProject,
      fileName: '第1章 潮声初起.txt',
      content: '夜雾压低了海面，灯塔顶层的铜铃轻轻一震。',
      skipEmbedding: true,
    })
    const chapterDocId = String(imported2.docId)

    // Link second document as a finalized chapter in finalization_outbox
    const db = new Database(path.join(kbProject, CANONICAL_PROJECT_DIRECTORY, CANONICAL_PROJECT_DATABASE))
    try {
      const draftRow = db.prepare('SELECT id FROM drafts LIMIT 1').get() as { id: number }
      db.prepare(`
        INSERT INTO finalization_outbox_all (
          finalization_id, draft_id, chapter_number, chapter_title, content_snapshot,
          content_hash, content_revision, target_file_name, knowledge_document_id, publication_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'fin-kb-1',
        draftRow.id,
        1,
        '潮声初起',
        '夜雾压低了海面，灯塔顶层的铜铃轻轻一震。',
        'a'.repeat(64),
        1,
        '第1章 潮声初起.txt',
        chapterDocId,
        'published',
      )
    } finally {
      db.close()
    }

    // 3. Status + filtered listing distinguish imported docs vs finalized chapters
    const statusAfter = await callToolJson('pagekin_get_knowledge_status', { projectPath: kbProject })
    expect(statusAfter).toMatchObject({
      documentCount: 2,
      importedCount: 1,
      finalizedChapterCount: 1,
      totalChunks: 2,
      vectorDimension: 0,
      hasVectors: false,
      vectorlessCount: 2,
      keywordSearchReady: true,
      semanticSearchReady: false,
    })

    const importedOnly = await callToolJson('pagekin_list_knowledge_documents', { projectPath: kbProject, source: 'imported' })
    expect(importedOnly.count).toBe(1)
    expect(importedOnly.documents).toEqual([
      expect.objectContaining({ id: docId1, fileName: '01_主权典当宪章.md', source: 'imported' }),
    ])

    const chaptersOnly = await callToolJson('pagekin_list_knowledge_documents', { projectPath: kbProject, source: 'chapters' })
    expect(chaptersOnly.count).toBe(1)
    expect(chaptersOnly.documents).toEqual([
      expect.objectContaining({ id: chapterDocId, source: 'finalized-chapter', finalizedChapter: 1 }),
    ])

    // 4. Read full document by docId and by fileName (without extension)
    const readById = await callToolJson('pagekin_read_knowledge_document', { projectPath: kbProject, docId: docId1 })
    expect(readById).toMatchObject({
      found: true,
      docId: docId1,
      fileName: '01_主权典当宪章.md',
      contentSource: 'project-copy',
      available: true,
      indexStatus: 'current',
    })
    expect(String(readById.content)).toContain('双向等价契约')

    const readByStem = await callToolJson('pagekin_read_knowledge_document', { projectPath: kbProject, fileName: '01_主权典当宪章' })
    expect(readByStem).toMatchObject({ found: true, docId: docId1 })

    // 5. Update imported doc with automatic reindex and verify search immediately finds new text
    const updated = await callToolJson('pagekin_update_knowledge_document', {
      projectPath: kbProject,
      docId: docId1,
      content: '主权典当行实行三阶黄铜秤规约，冬至盲拍仅对持牌行商开放。',
      reindex: true,
    })
    expect(updated).toMatchObject({ updated: true, reindexed: true, docId: docId1, chunkCount: 1 })

    const searchNew = await callToolJson('pagekin_search_knowledge', { projectPath: kbProject, query: '冬至盲拍', topK: 5 })
    expect(searchNew).toMatchObject({
      modeUsed: 'fts',
      count: 1,
      results: [expect.objectContaining({ documentId: docId1, text: expect.stringContaining('三阶黄铜秤规约') })],
    })

    // 6. Finalized chapters are protected against update and deletion via KB MCP tools
    const blockedUpdate = await core.handleRequest({
      jsonrpc: '2.0',
      id: 201,
      method: 'tools/call',
      params: {
        name: 'pagekin_update_knowledge_document',
        arguments: { projectPath: kbProject, docId: chapterDocId, content: '非法改写定稿' },
      },
    })
    expect((blockedUpdate?.result as { isError?: boolean; content: Array<{ text: string }> })).toMatchObject({
      isError: true,
      content: [expect.objectContaining({ text: 'FINALIZED_CHAPTER_KB_READ_ONLY' })],
    })

    const blockedDelete = await core.handleRequest({
      jsonrpc: '2.0',
      id: 202,
      method: 'tools/call',
      params: {
        name: 'pagekin_delete_knowledge_document',
        arguments: { projectPath: kbProject, docId: chapterDocId },
      },
    })
    expect((blockedDelete?.result as { isError?: boolean; content: Array<{ text: string }> })).toMatchObject({
      isError: true,
      content: [expect.objectContaining({ text: 'FINALIZED_CHAPTER_KB_READ_ONLY' })],
    })

    // 7. Delete imported doc succeeds and removes it from catalog & search
    const deleted = await callToolJson('pagekin_delete_knowledge_document', { projectPath: kbProject, docId: docId1 })
    expect(deleted).toMatchObject({ deleted: true, found: true, docId: docId1 })
    const afterDelete = await callToolJson('pagekin_list_knowledge_documents', { projectPath: kbProject, source: 'imported' })
    expect(afterDelete.count).toBe(0)

    // 8. Vector backfill without embedding model returns clear structured error instead of crashing
    const backfillNoModel = await core.handleRequest({
      jsonrpc: '2.0',
      id: 203,
      method: 'tools/call',
      params: {
        name: 'pagekin_backfill_knowledge_vectors',
        arguments: { projectPath: kbProject },
      },
    })
    const backfillResult = backfillNoModel?.result as { isError?: boolean; content: Array<{ text: string }> }
    expect(backfillResult.isError).toBe(true)
    expect(JSON.parse(backfillResult.content[0]!.text)).toMatchObject({
      success: false,
      error: 'EMBEDDING_MODEL_NOT_CONFIGURED',
    })
  })

  it('lists chapter version history and reads the chosen historical draft', async () => {
    const db = new Database(path.join(projectPath, CANONICAL_PROJECT_DIRECTORY, CANONICAL_PROJECT_DATABASE))
    try {
      DraftRepository.create({ chapterNumber: 1, source: 'rewrite', content: '林岚在涨潮前登上了灯塔。', wordCount: 13 }, db)
    } finally {
      db.close()
    }

    const history = await callToolJson('pagekin_list_chapter_versions', { chapterNumber: 1 })
    expect(history).toMatchObject({
      projectPath, chapterNumber: 1, count: 2,
      versions: [
        { draftId: expect.any(Number), version: 1, source: 'write', dependenciesStale: false, createdAt: expect.any(String) },
        { draftId: expect.any(Number), version: 2, source: 'rewrite' },
      ],
    })
    const [older] = history.versions as Array<{ draftId: number }>
    const selected = await callToolJson('pagekin_read_chapter', { draftId: older.draftId })
    expect(selected.chapter).toMatchObject({ version: 1, content: expect.stringContaining('顶层的铜铃') })
  })

  it('writes characters, chapter blueprints, and chapter drafts directly into Pagekin SQLite with ready roster projection', async () => {
    // Use a clean project with no legacy raw character inserts so identity projection starts fresh
    const cleanProject = path.join(rootDir, 'book-pawnbroker')
    const canonicalDir = path.join(cleanProject, CANONICAL_PROJECT_DIRECTORY)
    fs.mkdirSync(canonicalDir, { recursive: true })
    fs.writeFileSync(
      path.join(canonicalDir, 'project.json'),
      JSON.stringify(createCanonicalProjectManifest({
        projectId: '22222222-2222-4222-8222-222222222222',
        createdAt: '2026-11-27T00:00:00.000Z',
      }), null, 2),
      'utf8',
    )
    const dbPath = path.join(canonicalDir, CANONICAL_PROJECT_DATABASE)
    const initDb = new Database(dbPath)
    try {
      initDb.pragma('foreign_keys = ON')
      initDb.transaction(() => initializeLegacyBaselineSchema(initDb))()
      migrateSchema(new SqliteSchemaAdapter(initDb), getDesktopMigrationRegistry(), CURRENT_DESKTOP_SCHEMA_VERSION)
    } finally {
      initDb.close()
    }

    // 1. Update project_core even when no 'main' row existed yet
    const coreRes = await callToolJson('pagekin_update_project_core', {
      projectPath: cleanProject,
      updates: {
        projectName: '末世典当行',
        genre: '末世',
        targetAudience: '男频',
        totalChapters: 58,
        wordsPerChapter: 2500,
        writingLanguage: 'en-US',
        coreOutline: '旧典当行在灰潮降临后成为唯一安全区。',
        premise: '每一笔等价交换都在延迟末日。',
      },
    })
    expect(coreRes.core).toMatchObject({
      projectName: '末世典当行',
      genre: '末世',
      targetAudience: '男频',
      totalChapters: 58,
      wordsPerChapter: 2500,
    })

    // 2. Upsert characters + relationship and verify roster consistency
    const charCreated = await callToolJson('pagekin_upsert_characters', {
      projectPath: cleanProject,
      characters: [
        {
          name: 'Arthur Pendelton',
          role: 'protagonist',
          age: '34',
          personality: '冷静精明',
          abilities: '末世等价估价之眼',
          relationships: [{ target: 'Maya Chen', relation: '首位契约顾客' }],
        },
        {
          name: 'Maya Chen',
          role: 'supporting',
          age: '26',
          background: '急诊科外科医生',
        },
      ],
    })
    expect(charCreated).toMatchObject({ upserted: true, createdCount: 2, updatedCount: 0, relationshipCount: 1 })

    // Re-upsert to verify in-place update by name + adding a 3rd character
    const charUpdated = await callToolJson('pagekin_upsert_characters', {
      projectPath: cleanProject,
      characters: [
        { name: 'Arthur Pendelton', role: 'protagonist', notes: '持有 3 级安全区契约' },
        { name: 'Vex', role: 'antagonist', motivation: '强夺安全区地契' },
      ],
    })
    expect(charUpdated).toMatchObject({ upserted: true, createdCount: 1, updatedCount: 1 })

    const charList = await callToolJson('pagekin_list_characters', { projectPath: cleanProject })
    expect(charList.count).toBe(3)
    expect(charList.characters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Arthur Pendelton', role: 'protagonist', notes: '持有 3 级安全区契约' }),
      expect.objectContaining({ name: 'Maya Chen', role: 'supporting' }),
      expect.objectContaining({ name: 'Vex', role: 'antagonist' }),
    ]))

    const verifyDb = new Database(dbPath, { readonly: true })
    try {
      const roster = CharacterRosterRepository.read(verifyDb)
      expect(roster.status).toBe('ready')
      expect(roster.entries).toHaveLength(3)
      expect(roster.renderedMarkdown).toContain('Arthur Pendelton')
      const archRow = verifyDb.prepare("SELECT characters_arch FROM project_core WHERE id = 'main'").get() as { characters_arch: string }
      expect(archRow.characters_arch).toContain('Arthur Pendelton')
      expect(archRow.characters_arch).toContain('Maya Chen')
    } finally {
      verifyDb.close()
    }

    // 3. Upsert chapter blueprints
    const bpRes = await callToolJson('pagekin_upsert_blueprints', {
      projectPath: cleanProject,
      blueprints: [
        {
          chapterNumber: 1,
          title: 'The Final Appraisal',
          role: '开篇',
          purpose: '展示末日降临与安全区觉醒',
          keyEvents: '阿瑟估价青铜怀表，灰潮席卷街道',
          characters: ['Arthur Pendelton', 'Maya Chen'],
          suspenseHook: '铁卷门外传来第一声叩击',
        },
        {
          chapterNumber: 2,
          title: 'Transparent Discount',
          role: '承接',
          purpose: '完成第一笔末世典当交易',
          keyEvents: '玛雅典当三小时睡眠记忆换取医疗包',
          characters: ['Arthur Pendelton', 'Maya Chen'],
        },
      ],
    })
    expect(bpRes).toMatchObject({ upserted: true, count: 2, chapterNumbers: [1, 2] })

    const bpList = await callToolJson('pagekin_list_blueprints', { projectPath: cleanProject, startChapter: 1, endChapter: 5 })
    expect(bpList.count).toBe(2)
    expect(bpList.blueprints).toEqual([
      expect.objectContaining({ chapterNumber: 1, title: 'The Final Appraisal', characters: ['Arthur Pendelton', 'Maya Chen'] }),
      expect.objectContaining({ chapterNumber: 2, title: 'Transparent Discount' }),
    ])

    // 4. Save chapter prose: create -> update in-place -> create new version -> block finalized draft overwrite
    const ch1Created = await callToolJson('pagekin_save_chapter', {
      projectPath: cleanProject,
      chapterNumber: 1,
      content: 'Chapter 1: The Final Appraisal\n\nRain tapped against the pawnshop grille.',
    })
    expect(ch1Created).toMatchObject({ saved: true, chapterNumber: 1, version: 1, mode: 'created' })

    const ch1Updated = await callToolJson('pagekin_save_chapter', {
      projectPath: cleanProject,
      chapterNumber: 1,
      content: 'Chapter 1: The Final Appraisal\n\nAsh drifted past the bronze sign.',
    })
    expect(ch1Updated).toMatchObject({ saved: true, chapterNumber: 1, version: 1, mode: 'updated', draftId: ch1Created.draftId })

    const ch1V2 = await callToolJson('pagekin_save_chapter', {
      projectPath: cleanProject,
      chapterNumber: 1,
      content: 'Chapter 1 (V2)\n\nThe brass bell rang once.',
      createNewVersion: true,
    })
    expect(ch1V2).toMatchObject({ saved: true, chapterNumber: 1, version: 2, mode: 'created' })

    for (const invalid of [
      { chapterNumber: 2, draftId: ch1V2.draftId },
      { chapterNumber: 1, draftId: 'bad' },
      { chapterNumber: 1, draftId: ch1V2.draftId, createNewVersion: true },
    ]) {
      const rejected = await core.handleRequest({
        jsonrpc: '2.0', id: 90, method: 'tools/call',
        params: { name: 'pagekin_save_chapter', arguments: { projectPath: cleanProject, content: 'Wrong chapter', ...invalid } },
      })
      expect(rejected?.result).toMatchObject({ isError: true })
    }

    const ch1Read = await callToolJson('pagekin_read_chapter', { projectPath: cleanProject, chapterNumber: 1 })
    expect((ch1Read.chapter as { content: string; version: number })).toMatchObject({
      version: 2,
      content: 'Chapter 1 (V2)\n\nThe brass bell rang once.',
    })

    // Mark v2 finalized and ensure explicit write to it is rejected
    const finDb = new Database(dbPath)
    try {
      finDb.prepare("UPDATE drafts_all SET status = 'finalized' WHERE id = ?").run(ch1V2.draftId)
    } finally {
      finDb.close()
    }
    const finalizedWrite = await core.handleRequest({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {
        name: 'pagekin_save_chapter',
        arguments: {
          projectPath: cleanProject,
          chapterNumber: 1,
          draftId: ch1V2.draftId,
          content: 'Attempt to mutate finalized draft',
        },
      },
    })
    expect((finalizedWrite?.result as { isError?: boolean; content: Array<{ text: string }> })).toMatchObject({
      isError: true,
      content: [expect.objectContaining({ text: 'DRAFT_FINALIZED_READ_ONLY' })],
    })
  })

  it('does not open a malformed migration receipt as a fresh profile', () => {
    const outerRoot = path.join(rootDir, 'bad-migration')
    fs.mkdirSync(path.join(outerRoot, '.migration'), { recursive: true })
    fs.writeFileSync(path.join(outerRoot, '.migration', 'receipt.json'), JSON.stringify({ generation: '../' }))
    expect(() => new PagekinMCPServerCore({ dataRoot: outerRoot })).toThrow('GLOBAL_RECEIPT_INVALID')
  })

  it('auto-resolves active generation directory from .migration/receipt.json when given outer app data root', async () => {
    const outerRoot = path.join(rootDir, 'migrated-app-data')
    const genId = '6cfbba72-c2fa-4fe0-87af-2769aeb00c10'
    const genDir = path.join(outerRoot, 'generations', genId)
    fs.mkdirSync(path.join(outerRoot, '.migration'), { recursive: true })
    fs.mkdirSync(genDir, { recursive: true })
    fs.writeFileSync(path.join(outerRoot, '.migration', 'receipt.json'), JSON.stringify({ version: 1, completed: true, generation: genId, preservedUnknownCount: 0, requiredObjects: ['config.json'] }), 'utf8')
    fs.writeFileSync(path.join(genDir, 'config.json'), JSON.stringify({ theme: 'dark', locale: 'en-US', editorFontSize: 20 }), 'utf8')

    const genCore = new PagekinMCPServerCore({ dataRoot: outerRoot })
    const res = await genCore.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'pagekin_get_settings', arguments: {} },
    })
    const parsed = JSON.parse((res?.result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>
    expect(parsed).toMatchObject({ theme: 'dark', locale: 'en-US', editorFontSize: 20 })
  })
})
