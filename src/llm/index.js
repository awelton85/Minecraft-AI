import { AnthropicProvider } from './anthropic.js';
import { OpenAICompatProvider } from './openai.js';
import { ClaudeCodeProvider } from './claudecode.js';
import { OpenRouterProvider } from './openrouter.js';

export const PROVIDERS = ['anthropic', 'lmstudio', 'openrouter', 'claude-code'];

/**
 * Creates a provider from settings. `override` = character-level { provider, model }.
 * Providers are cheap to construct, so the Agent builds a fresh one whenever settings change.
 */
export function createProvider(name, settings, settingsManager, override = {}) {
  const llm = settings.llm || {};
  if (name === 'anthropic') {
    const cfg = llm.anthropic || {};
    return new AnthropicProvider({
      apiKey: settingsManager.getSecret('anthropicApiKey'),
      model: override.model || cfg.model,
      effort: cfg.effort,
      maxTokens: cfg.maxTokens,
      refusalFallback: cfg.refusalFallback,
    });
  }
  if (name === 'lmstudio') {
    const cfg = llm.lmstudio || {};
    return new OpenAICompatProvider({
      baseUrl: cfg.baseUrl,
      apiKey: settingsManager.getSecret('lmstudioApiKey'),
      model: override.model || cfg.model,
      toolMode: cfg.toolMode,
      temperature: cfg.temperature,
      maxTokens: cfg.maxTokens,
      contextTokens: cfg.contextTokens,
    });
  }
  if (name === 'openrouter') {
    const cfg = llm.openrouter || {};
    return new OpenRouterProvider({
      apiKey: settingsManager.getSecret('openrouterApiKey'),
      model: override.model || cfg.model,
      toolMode: cfg.toolMode,
      temperature: cfg.temperature,
      maxTokens: cfg.maxTokens,
      contextTokens: cfg.contextTokens,
    });
  }
  if (name === 'claude-code') {
    const cfg = llm.claudeCode || {};
    return new ClaudeCodeProvider({
      model: override.model || cfg.model,
      effort: cfg.effort,
      cliPath: cfg.cliPath,
      timeoutSeconds: cfg.timeoutSeconds,
    });
  }
  throw new Error(`Unknown LLM provider "${name}" (use one of: ${PROVIDERS.join(', ')})`);
}

export function describeLLMError(err) {
  return OpenRouterProvider.describeError(err) || ClaudeCodeProvider.describeError(err) || AnthropicProvider.describeError(err) || OpenAICompatProvider.describeError(err) || err?.message || String(err);
}

export function isRetryableLLMError(provider, err) {
  if (err?.name === 'AbortError') return false;
  if (provider?.name === 'anthropic') return AnthropicProvider.isRetryable(err);
  if (provider?.name === 'claude-code') return ClaudeCodeProvider.isRetryable(err);
  if (provider?.name === 'openrouter') return OpenRouterProvider.isRetryable(err);
  return true;
}
