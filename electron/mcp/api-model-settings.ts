import { randomUUID } from 'node:crypto'
import type { ModelProfile } from '../../src/shared/ipc-channels'
import { applyModelProfileSelection, clearContextWindowOverride, createModelProfileDraft, sameModelIdentity } from '../../src/shared/model-profile-draft'
import { modelTemperatureLimits } from '../../src/shared/model-temperature'
import { BUILTIN_PRESETS, hasRequiredApiKey, parseHttpEndpoint, resolveModelProfileBudgetCapabilities, resolveModelProfileReasoningMapping } from '../../src/shared/provider-presets'
import { REASONING_EFFORTS, type ReasoningOverride } from '../../src/shared/reasoning-types'

import { MODEL_PROTOCOLS as protocols, isModelProtocol } from '../../src/shared/model-protocols'

const presets = BUILTIN_PRESETS
const efforts: readonly ReasoningOverride[] = ['auto', ...REASONING_EFFORTS]

export const apiModelSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', description: 'Existing profile ID from pagekin_list_models. Omit to create or reuse a named profile.' },
    provider: { type: 'string', enum: presets.map(p => p.provider), description: 'Required on creation. Official providers supply the endpoint and protocol.' },
    modelName: { type: 'string', description: 'Provider model ID, required on creation.' },
    name: { type: 'string', description: 'Display name. Use separate names for different accounts.' },
    baseUrl: { type: 'string', description: 'API base URL, required for a custom provider.' },
    protocol: { type: 'string', enum: protocols },
    apiKey: { type: 'string', writeOnly: true, description: 'Credential for this endpoint. Omit on edits to keep the stored key. Keys can also be entered in the desktop settings.' },
    temperature: { type: 'number', minimum: 0, maximum: 2 },
    contextWindowTokens: { type: ['integer', 'null'], minimum: 1, description: 'Manual context window. Send null to use the provider or model default.' },
    maxTokens: { type: 'integer', minimum: 1, description: 'Maximum output tokens per request.' },
    reasoningOverride: { type: 'string', enum: efforts, description: 'Use auto or a thinking effort supported by the selected model.' },
  },
} as const

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  if (args[key] === undefined) return undefined
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Expected a non-empty string for ${key}.`)
  return value.trim()
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`Expected a positive integer for ${label}.`)
  return value
}

export function isWritingApiModel(model: ModelProfile): boolean {
  return isModelProtocol(model.protocol) && (!model.purposes || model.purposes.some(p => p === 'generation' || p === 'refinement' || p === 'summary'))
}

// Compare the entire endpoint so a key cannot silently follow an edit to a different gateway or route.
function endpointIdentity(value: string): string {
  return (parseHttpEndpoint(value)?.href ?? value).replace(/\/+$/, '')
}

export function configureApiModel(models: ModelProfile[], args: Record<string, unknown>): ModelProfile {
  if (Object.keys(args).some(key => !Object.hasOwn(apiModelSchema.properties, key))) throw new Error('Unknown API model setting.')
  const id = optionalString(args, 'id')
  let previous = id ? models.find(m => m.id === id) : undefined
  if (id && !previous) throw new Error('Model ID not found. Use pagekin_list_models to find an existing profile.')
  if (previous && !isWritingApiModel(previous)) throw new Error('Select a writing API model.')

  const provider = optionalString(args, 'provider') ?? previous?.provider
  const preset = presets.find(p => p.provider === provider)
  if (!preset) throw new Error('Choose a supported API provider.')
  const modelName = optionalString(args, 'modelName') ?? previous?.modelName
  if (!modelName) throw new Error('modelName is required.')
  const name = optionalString(args, 'name') ?? previous?.name ?? modelName
  const sameProvider = previous?.provider === provider
  const protocol = optionalString(args, 'protocol') ?? (sameProvider ? previous?.protocol : preset.protocol)
  if (!protocols.some(p => p === protocol)) throw new Error('Unsupported API protocol.')
  const baseUrl = optionalString(args, 'baseUrl') ?? (sameProvider ? previous?.baseUrl : preset.baseUrl) ?? ''
  const endpoint = parseHttpEndpoint(baseUrl)
  if (!endpoint || endpoint.username || endpoint.password || ((endpoint.search || endpoint.hash) && previous?.baseUrl !== baseUrl)) {
    throw new Error('Provide an HTTP(S) API base URL without embedded credentials, query or fragment.')
  }
  if (!id) {
    const matches = models.filter(m => isWritingApiModel(m) && m.provider === provider && m.protocol === protocol
      && endpointIdentity(m.baseUrl) === endpointIdentity(baseUrl) && m.modelName === modelName && m.name === name)
    if (matches.length > 1) throw new Error('Multiple matching profiles. Select one by ID.')
    previous = matches[0]
  }

  const suppliedKey = optionalString(args, 'apiKey')
  if (!suppliedKey && previous?.apiKey && endpointIdentity(previous.baseUrl) !== endpointIdentity(baseUrl)) {
    throw new Error('Supply a key for the new endpoint or create a separate profile.')
  }
  const draft = previous ?? createModelProfileDraft({ id: randomUUID(), purposes: ['generation', 'refinement', 'summary'] })
  const next = applyModelProfileSelection(draft, {
    provider: preset.provider as ModelProfile['provider'], protocol: protocol as ModelProfile['protocol'], baseUrl, modelName,
  })
  next.name = name
  next.apiKey = suppliedKey ?? draft.apiKey
  if (!hasRequiredApiKey(next)) throw new Error('An API key is required for this endpoint.')
  if (next.learnedContextWindow && !sameModelIdentity(next, next.learnedContextWindow)) delete next.learnedContextWindow
  if (args.maxTokens !== undefined) {
    const tokens = positiveInteger(args.maxTokens, 'maxTokens')
    const limit = next.capabilities?.maxOutputTokens
    if (limit && next.capabilitySources?.maxOutputTokens !== 'unknown' && tokens > limit) throw new Error('maxTokens exceeds the model output limit.')
    next.maxTokens = tokens
  }
  if (args.temperature !== undefined) {
    const { fixed, max } = modelTemperatureLimits(next)
    if (fixed || typeof args.temperature !== 'number' || !Number.isFinite(args.temperature) || args.temperature < 0 || args.temperature > max) {
      throw new Error('Temperature is outside the supported settings for this model.')
    }
    next.temperature = args.temperature
  }
  if (args.reasoningOverride !== undefined) {
    const effort = efforts.find(e => e === args.reasoningOverride)
    const mapping = resolveModelProfileReasoningMapping(next)
    if (!effort || (effort !== 'auto' && !mapping?.supportedEfforts.includes(effort) && !(effort === 'off' && mapping?.adapter === 'gemini-thinking-level'))) {
      throw new Error('Unsupported thinking effort for this model.')
    }
    next.reasoningOverride = effort
  }
  if (args.contextWindowTokens === null) return clearContextWindowOverride(next)
  if (args.contextWindowTokens !== undefined) {
    const tokens = positiveInteger(args.contextWindowTokens, 'contextWindowTokens')
    const limit = next.capabilitySources?.contextWindowTokens === 'endpoint' ? next.capabilities?.contextWindowTokens : resolveModelProfileBudgetCapabilities(next)?.contextWindowTokens
    if (limit && tokens > limit) throw new Error('contextWindowTokens exceeds the model context limit.')
    const manual = applyModelProfileSelection({ ...next, capabilitySources: { ...next.capabilitySources, contextWindowTokens: 'unknown' } }, {}, { contextWindowTokens: tokens })
    return { ...manual, maxTokens: next.maxTokens, capabilitySources: { ...manual.capabilitySources, contextWindowTokens: 'manual' } }
  }
  return next
}
