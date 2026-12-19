import type { ModelProfile } from './ipc-channels'

const KIMI_HOSTS = new Set(['api.moonshot.cn', 'api.moonshot.ai'])
const KIMI_FIXED = ['kimi-k3', 'kimi-k2.7', 'kimi-k2.6', 'kimi-k2.5']
const CLAUDE_FIXED = ['claude-fable-5', 'claude-mythos', 'claude-opus-5', 'claude-sonnet-5',
  'claude-haiku-5', 'claude-opus-4-8', 'claude-opus-4-7']

function isFamily(name: string, prefixes: string[]): boolean {
  const id = name.trim().toLowerCase()
  return prefixes.some(prefix => id === prefix || id.startsWith(`${prefix}-`))
}

export function modelTemperatureLimits(model: Pick<ModelProfile, 'protocol' | 'modelName' | 'baseUrl'>) {
  const endpoint = URL.parse(model.baseUrl)
  const kimi = endpoint?.protocol === 'https:' && KIMI_HOSTS.has(endpoint.hostname)
  const fixed = kimi && isFamily(model.modelName, KIMI_FIXED)
    || model.protocol === 'anthropic' && isFamily(model.modelName, CLAUDE_FIXED)
  return { fixed, max: kimi || model.protocol === 'anthropic' ? 1 : 2, validate: kimi && !fixed }
}
