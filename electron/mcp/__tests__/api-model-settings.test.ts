import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PagekinMCPServerCore } from '../pagekin-mcp-core'
import type { ModelProfile } from '../../../src/shared/ipc-channels'

let root: string
let core: PagekinMCPServerCore
const key = 'test-only-model-credential'
const profile = { provider: 'gemini', modelName: 'gemini-3.8-flash', apiKey: key }

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pagekin-api-model-'))
  core = new PagekinMCPServerCore({ dataRoot: root })
})
afterEach(() => {
  vi.unstubAllGlobals()
  fs.rmSync(root, { recursive: true, force: true })
})

async function call(name: string, args: Record<string, unknown>) {
  const res = await core.handleRequest({ id: 1, method: 'tools/call', params: { name, arguments: args } })
  const result = res!.result as { content: [{ text: string }]; isError?: true }
  expect(result.content[0].text).not.toContain(key)
  const value = result.content[0].text
  return { error: result.isError ?? false, data: value.startsWith('{') ? JSON.parse(value) : { message: value } }
}
const save = (args: Record<string, unknown>) => call('pagekin_save_api_model', args)

it('reuses a named profile on retries, preserves the secret and other settings on edits, and accepts a separate account', async () => {
  const { data } = await save(profile)
  expect(data).toMatchObject({ created: true, model: { hasApiKey: true, protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com' } })
  expect((await save(profile)).data).toMatchObject({ created: false, model: { id: data.model.id } })
  await save({ ...profile, name: 'Second account', apiKey: 'second-test-key' })
  const edited = await save({ id: data.model.id, name: 'Writing', contextWindowTokens: 8192, temperature: 0.4, reasoningOverride: 'low' })
  expect(edited.data.model).toMatchObject({ name: 'Writing', capabilities: { contextWindowTokens: 8192 }, temperature: 0.4, reasoningOverride: 'low' })
  const stored = () => JSON.parse(fs.readFileSync(path.join(root, 'models.json'), 'utf8')) as ModelProfile[]
  expect(stored()).toHaveLength(2)
  expect(stored()[0]).toMatchObject({ apiKey: key, capabilitySources: { contextWindowTokens: 'manual' } })
  await save({ id: data.model.id, contextWindowTokens: null })
  expect(stored()[0].capabilitySources?.contextWindowTokens).not.toBe('manual')
  expect((await call('pagekin_list_models', {})).data.count).toBe(2)
})

it('rejects bad input and keeps credentials bound to the saved endpoint', async () => {
  const { data } = await save(profile)
  const id = data.model.id
  const file = path.join(root, 'models.json')
  const before = fs.readFileSync(file, 'utf8')
  for (const edit of [{ baseUrl: 'https://gateway.example/v1' }, { maxTokens: -1 }, { temperature: 8 },
    { contextWindowTokens: 1.5 }, { reasoningOverride: 'invalid' }, { protocol: 'unsupported' }, { unknown: true }]) {
    expect((await save({ id, ...edit })).error).toBe(true)
  }
  expect(fs.readFileSync(file, 'utf8')).toBe(before)
  expect((await save({ id, baseUrl: 'https://gateway.example', apiKey: 'replacement-test-key' })).error).toBe(false)
  expect((await save({ id: 'missing', name: 'Should fail' })).error).toBe(true)
  fs.writeFileSync(file, '{incomplete')
  expect((await save(profile)).error).toBe(true)
  expect(fs.readFileSync(file, 'utf8')).toBe('{incomplete')
})

it('probes a saved profile using its key and reports only the HTTP status on failure', async () => {
  const { data } = await save(profile)
  const fetch = vi.fn().mockResolvedValueOnce(new Response(key, { status: 402 }))
    .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] }))
  vi.stubGlobal('fetch', fetch)
  const probe = () => call('pagekin_test_api_model', { id: data.model.id })
  expect(await probe()).toMatchObject({ error: true, data: { success: false, httpStatus: 402 } })
  expect(await probe()).toMatchObject({ error: false, data: { success: true } })
  expect(fetch.mock.calls[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent')
  expect(fetch.mock.calls[0][1].headers['x-goog-api-key']).toBe(key)
})
