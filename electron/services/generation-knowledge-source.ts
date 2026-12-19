import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Connection, Table } from '@lancedb/lancedb'
import type { EmbeddingSpaceIdentity, KnowledgeCorpusKind } from '../vector-store'
import { isDocumentCopyIndexCurrent, KNOWLEDGE_COPY_MARKER, readKnowledgeCopy, tableSupportsField } from '../vector-store'

import { firstOfEach, fullTextFilter, fullTextTerms, rankFullText } from '../../src/shared/full-text-search'
import type { GenerationKnowledgeItem, GenerationKnowledgeSnapshot } from '../../src/shared/generation-knowledge'
export type { GenerationKnowledgeItem, GenerationKnowledgeSnapshot } from '../../src/shared/generation-knowledge'

type Row = Record<string, unknown>
const fail = (code: string): never => { throw new Error(`GENERATION_KNOWLEDGE_${code}`) }
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const quote = (text: string) => `'${text.replace(/'/g, "''")}'`
const string = (value: unknown): string => typeof value === 'string' && value.length > 0 ? value : fail('INVALID_ROW')
const integer = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fail('INVALID_ROW')
const corpus = (value: unknown): KnowledgeCorpusKind => value === undefined ? 'unknown'
  : value === 'reference' || value === 'project-knowledge' || value === 'unknown' ? value : fail('INVALID_CORPUS')
function physicalDirectory(directory: string): void {
  const stat = fs.lstatSync(directory)
  const normalize = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
  if (!stat.isDirectory() || stat.isSymbolicLink() || normalize(fs.realpathSync.native(directory)) !== normalize(directory)) fail('UNSAFE_ROOT')
}
function registryBytes(root: string): string | null {
  const file = path.join(root, 'embedding-spaces.json')
  if (!fs.existsSync(file)) return null
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) fail('UNSAFE_REGISTRY')
  return fs.readFileSync(file, 'utf8')
}
interface Reader {
  root: string
  state: GenerationKnowledgeSnapshot['storageState']; canonicalRevision: number | null; documentsRevision: number | null
  chunks?: Table; documents?: Table; connection?: Connection; names: string[]
  pin(table: Table): Promise<void>
}
async function readStable<T>(root: string, read: (reader: Reader) => Promise<T>): Promise<T> {
  if (!path.isAbsolute(root)) fail('ABSOLUTE_ROOT_REQUIRED')
  const directory = path.join(root, 'lancedb')
  let connection: Connection | undefined
  const pinned: { table: Table; version: number }[] = []
  try {
    physicalDirectory(root)
    const registry = registryBytes(root)
    if (fs.existsSync(path.join(root, 'vectors.json')) || fs.existsSync(path.join(root, 'vectors.json.migration-journal.json'))) fail('LEGACY_PENDING')
    const reader: Reader = { root, state: 'absent', canonicalRevision: null, documentsRevision: null, names: [], async pin(table) {
      const entry = { table, version: 0 }; pinned.push(entry)
      entry.version = integer(await table.version())
      await table.checkout(entry.version)
    } }
    if (fs.existsSync(directory)) {
      physicalDirectory(directory)
      const { openLanceDatabase } = await import('../lance-database')
      connection = await openLanceDatabase(directory)
      reader.connection = connection
      reader.names = await connection.tableNames()
      const hasChunks = reader.names.includes('chunks'), hasDocuments = reader.names.includes('documents')
      if (hasChunks !== hasDocuments) fail('INCOMPLETE_TABLES')
      reader.state = hasChunks ? 'present' : 'empty'
      if (hasChunks) {
        reader.chunks = await connection.openTable('chunks'); await reader.pin(reader.chunks)
        reader.documents = await connection.openTable('documents'); await reader.pin(reader.documents)
        reader.canonicalRevision = pinned[0].version; reader.documentsRevision = pinned[1].version
      }
    }
    const result = await read(reader)
    for (const { table, version } of pinned) {
      await table.checkoutLatest()
      if (await table.version() !== version) fail('CHANGED_DURING_READ')
    }
    if (registryBytes(root) !== registry) fail('CHANGED_DURING_READ')
    if (connection) {
      if (!isDeepStrictEqual((await connection.tableNames()).sort(), [...reader.names].sort())) fail('CHANGED_DURING_READ')
    } else if (fs.existsSync(directory)) fail('CHANGED_DURING_READ')
    return result
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('GENERATION_KNOWLEDGE_')) throw error
    return fail('READ_FAILED')
  } finally {
    for (const { table } of pinned.reverse()) table.close()
    connection?.close()
  }
}
async function sourceItem(reader: Reader, row: Row, score: number): Promise<GenerationKnowledgeItem> {
  const chunkId = string(row.id), documentId = string(row.docId), text = string(row.text), fileName = string(row.fileName)
  const chunkIndex = integer(row.chunkIndex), kind = corpus(row.corpusKind)
  if (kind === 'reference' || !Number.isFinite(score)) fail('INELIGIBLE_SOURCE')
  const docs = await reader.documents!.query().where(`id = ${quote(documentId)}`).toArray()
  if (docs.length === 1 && !isDocumentCopyIndexCurrent(reader.root, documentId, docs[0].filePath)) fail('SOURCE_STALE')
  const chunks = await reader.chunks!.query().where(`\`docId\` = ${quote(documentId)}`).toArray()
  const ordered = chunks.sort((a, b) => integer(a.chunkIndex) - integer(b.chunkIndex))
  if (docs.length !== 1 || !ordered.length || integer(docs[0].chunkCount) !== ordered.length
    || string(docs[0].fileName) !== fileName || corpus(docs[0].corpusKind) !== kind
    || new Set(ordered.map(item => string(item.id))).size !== ordered.length
    || ordered.some((item, index) => integer(item.chunkIndex) !== index || integer(item.totalChunks) !== ordered.length
      || corpus(item.corpusKind) !== kind || string(item.fileName) !== fileName || typeof item.text !== 'string')) fail('DOCUMENT_INCOMPLETE')
  const same = ordered.filter(item => item.id === chunkId)
  if (same.length !== 1 || same[0].text !== text || integer(same[0].chunkIndex) !== chunkIndex) fail('SOURCE_MISMATCH')
  return { revision: reader.canonicalRevision!, chunkId, documentId, chunkIndex, text, fileName, score, corpusKind: kind, contentHash: hash(text),
    documentChunkCount: ordered.length, documentChunkSetHash: hash(JSON.stringify(ordered.map(item => item.text))) }
}
type KnowledgeSearch = {
  projectStorageRoot: string; query: string; topK?: number; queryVector?: number[]; embeddingSpace?: EmbeddingSpaceIdentity
  excludedDocumentIds?: readonly string[]
}
function requestedTopK(input: KnowledgeSearch): number {
  const topK = input.topK ?? 5
  if (typeof input.query !== 'string' || !Number.isSafeInteger(topK) || topK < 1 || topK > 100) fail('INVALID_REQUEST')
  return topK
}
function emptySnapshot(reader: Reader, query: string, topK: number): GenerationKnowledgeSnapshot {
  return { version: 1, state: 'empty', storageState: reader.state, query, topK, canonicalRevision: reader.canonicalRevision, documentsRevision: reader.documentsRevision, items: [] }
}
async function searchHits(reader: Reader, input: KnowledgeSearch, topK: number, includeReferenceText = false): Promise<{ row: Row; score: number }[]> {
  if (!reader.chunks) return []
  const staleDocIds = (await reader.documents!.query().toArray())
    .filter(doc => !isDocumentCopyIndexCurrent(reader.root, String(doc.id), doc.filePath))
    .map(doc => string(doc.id))
  const excluded = [...new Set([...staleDocIds, ...(input.excludedDocumentIds ?? [])])]
  const documentFilter = excluded.length ? `\`docId\` NOT IN (${excluded.map(quote).join(', ')})` : ''
  let hits: { row: Row; score: number }[] = []
  if (input.queryVector) {
    const bytes = registryBytes(reader.root)
    if (!bytes) fail('SPACE_NOT_MATCHED')
    const { validateRegistry } = await import('../vector-store')
    const registry = validateRegistry(JSON.parse(bytes!))
    const active = registry.spaces.filter(space => space.generation === registry.activeGeneration && space.status === 'active')
    if (active.length === 0) fail('SPACE_NOT_MATCHED')
    if (active.length !== 1 || !reader.names.includes(active[0].tableName)) fail('SPACE_UNPROVEN')
    if (!input.queryVector.every(Number.isFinite)) fail('INVALID_VECTOR')
    if (!input.embeddingSpace || active[0].modelFingerprint !== input.embeddingSpace.modelFingerprint
      || active[0].distanceMetric !== (input.embeddingSpace.distanceMetric ?? 'l2')
      || input.queryVector.length !== active[0].vectorDimension) fail('SPACE_NOT_MATCHED')
    const table = await reader.connection!.openTable(active[0].tableName); await reader.pin(table)
    if (!['l2', 'cosine', 'dot'].includes(active[0].distanceMetric)) fail('SPACE_UNPROVEN')
    const vectorFilterParts = [
      !includeReferenceText ? "`corpusKind` != 'reference'" : '',
      documentFilter,
    ].filter(Boolean)
    const vectorQuery = table.vectorSearch(input.queryVector).distanceType(active[0].distanceMetric as 'l2' | 'cosine' | 'dot')
    const rows = await (vectorFilterParts.length ? vectorQuery.where(vectorFilterParts.join(' AND ')) : vectorQuery).limit(topK).toArray()
    for (const hit of rows) {
      const canonical = await reader.chunks!.query().where(`id = ${quote(string(hit.id))}`).toArray()
      if (canonical.length !== 1 || ['docId', 'text', 'fileName', 'chunkIndex', 'totalChunks', 'corpusKind'].some(key => !isDeepStrictEqual(canonical[0][key], hit[key]))) fail('VECTOR_CANONICAL_MISMATCH')
      const distance = hit._distance
      if (typeof distance !== 'number' || !Number.isFinite(distance) || distance < 0 && active[0].distanceMetric !== 'dot') fail('INVALID_DISTANCE')
      hits.push({ row: canonical[0], score: active[0].distanceMetric === 'dot' ? 1 / (1 + Math.exp(distance)) : 1 / (1 + distance) })
    }
  }
  if (!hits.length) {
    const terms = fullTextTerms(input.query)
    const rows = await reader.chunks!.query().where(`${fullTextFilter(terms)}${documentFilter ? ` AND ${documentFilter}` : ''}`).toArray()
    const candidates = rows
      .filter(row => includeReferenceText || corpus(row.corpusKind) !== 'reference')
      .map(row => ({ row, text: string(row.text), fileName: string(row.fileName) }))
    const corpusFilter = !includeReferenceText && await tableSupportsField(reader.chunks, 'corpusKind')
      ? "`corpusKind` != 'reference'" : ''
    const ranked = rankFullText(candidates, terms, await reader.chunks!.countRows([corpusFilter, documentFilter].filter(Boolean).join(' AND ') || undefined))
    hits = firstOfEach(ranked, ({ row }) => JSON.stringify([string(row.row.docId), row.text])).slice(0, topK).map(({ row }) => ({ row: row.row, score: 0.5 }))
  }
  if (new Set(hits.map(hit => hit.row.id)).size !== hits.length) fail('DUPLICATE_CHUNK')
  return hits
}

export async function listStoredKnowledgeDocuments(projectStorageRoot: string) {
  return readStable(projectStorageRoot, async reader => {
    const rows = await reader.documents?.query().toArray() ?? []
    return rows.map(row => ({
      id: string(row.id),
      fileName: string(row.fileName),
      importedAt: typeof row.importedAt === 'string' ? row.importedAt : '',
      chunkCount: integer(row.chunkCount),
      corpusKind: corpus(row.corpusKind ?? undefined),
    }))
  })
}

export async function getStoredKnowledgeIndexStats(projectStorageRoot: string): Promise<{
  storageState: GenerationKnowledgeSnapshot['storageState']
  documentCount: number
  totalChunks: number
  vectorDimension: number
  hasVectors: boolean
  vectorlessCount: number
  activeModelFingerprint: string | null
}> {
  return readStable(projectStorageRoot, async reader => {
    if (!reader.chunks || !reader.documents) {
      return {
        storageState: reader.state,
        documentCount: 0,
        totalChunks: 0,
        vectorDimension: 0,
        hasVectors: false,
        vectorlessCount: 0,
        activeModelFingerprint: null,
      }
    }
    const documentCount = await reader.documents.countRows()
    const totalChunks = await reader.chunks.countRows()
    const bytes = registryBytes(reader.root)
    let activeSpace: {
      tableName: string
      vectorDimension: number
      modelFingerprint: string
    } | null = null
    if (bytes) {
      try {
        const { validateRegistry } = await import('../vector-store')
        const registry = validateRegistry(JSON.parse(bytes))
        const matched = registry.spaces.find(
          space => space.generation === registry.activeGeneration && space.status === 'active' && reader.names.includes(space.tableName),
        )
        if (matched) {
          activeSpace = {
            tableName: matched.tableName,
            vectorDimension: matched.vectorDimension,
            modelFingerprint: matched.modelFingerprint,
          }
        }
      } catch {
        activeSpace = null
      }
    }
    if (!activeSpace) {
      return {
        storageState: reader.state,
        documentCount,
        totalChunks,
        vectorDimension: 0,
        hasVectors: false,
        vectorlessCount: totalChunks,
        activeModelFingerprint: null,
      }
    }
    const vectorTable = await reader.connection!.openTable(activeSpace.tableName)
    await reader.pin(vectorTable)
    const canonicalIds = new Set(
      (await reader.chunks.query().select(['id']).toArray()).map(row => string(row.id)),
    )
    const vectorRows = await vectorTable.query().select(['id', 'vector']).toArray()
    const vectorizedIds = new Set<string>()
    for (const row of vectorRows) {
      const vec = row.vector
      const length = Array.isArray(vec)
        ? vec.length
        : ArrayBuffer.isView(vec) && 'length' in vec
          ? Number((vec as { length: number }).length)
          : 0
      if (length === activeSpace.vectorDimension && typeof row.id === 'string') {
        vectorizedIds.add(row.id)
      }
    }
    let vectorlessCount = 0
    for (const id of canonicalIds) {
      if (!vectorizedIds.has(id)) vectorlessCount += 1
    }
    return {
      storageState: reader.state,
      documentCount,
      totalChunks,
      vectorDimension: activeSpace.vectorDimension,
      hasVectors: true,
      vectorlessCount,
      activeModelFingerprint: activeSpace.modelFingerprint,
    }
  })
}

export async function readStoredKnowledgeDocument(
  projectStorageRoot: string,
  identifier: { docId?: string; fileName?: string },
): Promise<{
  found: boolean
  docId?: string
  fileName?: string
  importedAt?: string
  chunkCount?: number
  corpusKind?: KnowledgeCorpusKind
  contentSource?: 'project-copy' | 'chunks-fallback'
  available?: boolean
  edited?: boolean
  indexStatus?: 'current' | 'stale' | 'unavailable'
  contentHash?: string
  content?: string
}> {
  return readStable(projectStorageRoot, async reader => {
    if (!reader.documents || !reader.chunks) return { found: false }
    const docs = await reader.documents.query().toArray()
    const targetId = identifier.docId?.trim() || ''
    const targetName = identifier.fileName?.trim() || ''
    const stripExt = (name: string) => name.replace(/\.[^.]+$/, '')
    const matched = targetId
      ? docs.find(doc => String(doc.id) === targetId)
      : docs.find(doc => String(doc.fileName) === targetName)
        ?? docs.find(doc => stripExt(String(doc.fileName)) === stripExt(targetName))
    if (!matched) return { found: false }

    const docId = string(matched.id)
    const fileName = string(matched.fileName)
    const importedAt = typeof matched.importedAt === 'string' ? matched.importedAt : ''
    const chunkCount = integer(matched.chunkCount)
    const corpusKind = corpus(matched.corpusKind ?? undefined)

    if (typeof matched.filePath === 'string' && matched.filePath.startsWith(KNOWLEDGE_COPY_MARKER)) {
      const copy = readKnowledgeCopy(reader.root, docId)
      if (copy) {
        const currentHash = hash(copy.content)
        return {
          found: true,
          docId,
          fileName,
          importedAt,
          chunkCount,
          corpusKind,
          contentSource: 'project-copy',
          available: true,
          edited: copy.edited,
          indexStatus: !copy.indexDirty && currentHash === copy.indexedHash ? 'current' : 'stale',
          contentHash: currentHash,
          content: copy.content,
        }
      }
    }

    const chunkRows = await reader.chunks.query().where(`\`docId\` = ${quote(docId)}`).toArray()
    const ordered = chunkRows.sort((left, right) => integer(left.chunkIndex) - integer(right.chunkIndex))
    const content = ordered.map(row => string(row.text)).join('\n\n')
    return {
      found: true,
      docId,
      fileName,
      importedAt,
      chunkCount,
      corpusKind,
      contentSource: 'chunks-fallback',
      available: false,
      edited: false,
      indexStatus: 'unavailable',
      contentHash: hash(content),
      content,
    }
  })
}

/** Interactive searches include reference material and use the stored canonical text. */
export async function searchStoredKnowledge(
  input: Pick<KnowledgeSearch, 'projectStorageRoot' | 'query' | 'topK' | 'queryVector' | 'embeddingSpace'> & {
    includeReference?: boolean
  },
) {
  const topK = requestedTopK(input)
  const includeReference = input.includeReference !== false
  if (!input.queryVector && fullTextTerms(input.query).length === 0) return []
  return readStable(input.projectStorageRoot, async reader =>
    (await searchHits(reader, input, topK, includeReference)).map(({ row, score }) => ({
      chunkId: string(row.id),
      documentId: string(row.docId),
      chunkIndex: integer(row.chunkIndex),
      fileName: string(row.fileName),
      corpusKind: corpus(row.corpusKind ?? undefined),
      score,
      text: string(row.text),
    })),
  )
}

export async function captureGenerationKnowledge(input: KnowledgeSearch): Promise<GenerationKnowledgeSnapshot> {
  const topK = requestedTopK(input)
  return readStable(input.projectStorageRoot, async reader => {
    const snapshot = emptySnapshot(reader, input.query, topK)
    for (const hit of await searchHits(reader, input, topK)) snapshot.items.push(await sourceItem(reader, hit.row, hit.score))
    snapshot.state = snapshot.items.length ? 'stored' : 'empty'
    return snapshot
  })
}
export interface GenerationKnowledgeCandidates {
  canonicalRevision: number | null; documentsRevision: number | null
  candidates: { chunkId: string; text: string; score: number }[]
}
export async function recallGenerationKnowledgeCandidates(input: KnowledgeSearch): Promise<GenerationKnowledgeCandidates> {
  const topK = requestedTopK(input)
  return readStable(input.projectStorageRoot, async reader => ({
    canonicalRevision: reader.canonicalRevision, documentsRevision: reader.documentsRevision,
    candidates: (await searchHits(reader, input, topK)).map(hit => ({ chunkId: string(hit.row.id), text: string(hit.row.text), score: hit.score })),
  }))
}
export async function freezeGenerationKnowledge(input: {
  projectStorageRoot: string; query: string; topK: number; recalled: GenerationKnowledgeCandidates; picks: readonly { chunkId: string; score: number }[]
}): Promise<GenerationKnowledgeSnapshot | null> {
  return readStable(input.projectStorageRoot, async reader => {
    if (reader.canonicalRevision !== input.recalled.canonicalRevision || reader.documentsRevision !== input.recalled.documentsRevision) return null
    const snapshot = emptySnapshot(reader, input.query, input.topK)
    try {
      for (const pick of input.picks) {
        const rows = await reader.chunks!.query().where(`id = ${quote(pick.chunkId)}`).toArray()
        if (rows.length !== 1) fail('SOURCE_STALE')
        snapshot.items.push(await sourceItem(reader, rows[0], pick.score))
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'GENERATION_KNOWLEDGE_SOURCE_STALE') return null
      throw error
    }
    snapshot.state = snapshot.items.length ? 'stored' : 'empty'
    return snapshot
  })
}
export async function verifyGenerationKnowledge(input: { projectStorageRoot: string; snapshot: GenerationKnowledgeSnapshot }): Promise<void> {
  const expected = input.snapshot
  if (expected.version !== 1 || !Array.isArray(expected.items) || typeof expected.query !== 'string'
    || !Number.isSafeInteger(expected.topK) || expected.topK < 1 || expected.topK > 100
    || expected.items.length > expected.topK || expected.state !== (expected.items.length ? 'stored' : 'empty')
    || expected.items.some((item, index) => item.rank !== undefined && item.rank !== index + 1)) fail('INVALID_SNAPSHOT')
  await readStable(input.projectStorageRoot, async reader => {
    if (reader.state !== expected.storageState || reader.canonicalRevision !== expected.canonicalRevision || reader.documentsRevision !== expected.documentsRevision) fail('SOURCE_STALE')
    if (new Set(expected.items.map(item => item.chunkId)).size !== expected.items.length) fail('INVALID_SNAPSHOT')
    for (const item of expected.items) {
      if (!reader.chunks) fail('SOURCE_STALE')
      const rows = await reader.chunks!.query().where(`id = ${quote(string(item.chunkId))}`).toArray()
      const current = rows.length === 1 ? await sourceItem(reader, rows[0], item.score) : undefined
      if (!current || !isDeepStrictEqual(item.rank === undefined ? current : { ...current, rank: item.rank }, item)) fail('SOURCE_STALE')
    }
  })
}
