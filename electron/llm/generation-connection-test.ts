import type { LLMRequest, ModelProfile } from '../../src/shared/ipc-channels'
import { isLocalModelEndpoint } from '../../src/shared/provider-presets'
import { resolveGenerationParameters } from './generation-parameter-policy'
import { LLMFactory } from './llm-factory'

export function connectionTestTimeoutMs(model: ModelProfile): number {
  return isLocalModelEndpoint(model) ? 120_000 : 30_000
}

export function probeGenerationConnection(model: ModelProfile, signal: AbortSignal, creativeStrategy: LLMRequest['creativeStrategy'] = 'auto') {
  return LLMFactory.getProvider(model).generate(model, [{ role: 'user', content: 'Say "hello" and nothing else.' }], {
    ...resolveGenerationParameters(model, { maxTokens: 1024, reasoningStage: 'general', creativeStrategy }),
    signal,
  })
}
