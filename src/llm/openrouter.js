import { OpenAICompatProvider } from './openai.js';

export const OPENROUTER_URL = 'https://openrouter.ai/api/v1';

/**
 * OpenRouter: one API key, hundreds of hosted models, OpenAI-compatible API. Reuses the LM Studio provider
 * (same message format, tool modes and text tool-call recovery) with OpenRouter's own model list, context
 * sizes, error messages and spend check.
 *
 * Unlike LM Studio there is no "whatever is loaded": a model id must be chosen.
 * No extra identifying headers are sent (OpenRouter's optional HTTP-Referer / X-Title are not needed).
 */
export class OpenRouterProvider extends OpenAICompatProvider {
  constructor({ apiKey, model, toolMode, temperature, maxTokens, contextTokens, baseUrl } = {}) {
    // baseUrl is only overridden by tests; settings always use OpenRouter.
    super({ baseUrl: baseUrl || OPENROUTER_URL, apiKey: apiKey || 'missing-key', model, toolMode, temperature, maxTokens, contextTokens: contextTokens || 32768 });
    this.name = 'openrouter';
    this.hasKey = Boolean(apiKey);
    this.autoContext = !contextTokens; // 0 / blank = use the model's own context size from OpenRouter's model list
    this._fetch = (p, opts = {}) => fetch(`${this.baseUrl}${p}`, {
      ...opts, headers: { Authorization: `Bearer ${apiKey}`, ...(opts.headers || {}) }, signal: opts.signal || AbortSignal.timeout(15000),
    });
  }

  async resolveModel() {
    if (!this.hasKey) throw tag(new Error('No OpenRouter API key. Add one in Settings (OpenRouter section) or set OPENROUTER_API_KEY.'), 'nokey');
    if (!this.configuredModel) throw tag(new Error('No OpenRouter model chosen. Pick one in Settings (OpenRouter > Model), e.g. "qwen/qwen3-235b-a22b".'), 'nomodel');
    this.model = this.configuredModel;
    if (this.autoContext && !this._ctxChecked) {
      this._ctxChecked = true;
      try {
        const info = (await this.modelInfo()).find((m) => m.id === this.model);
        if (info?.context_length) this.maxContextChars = Math.floor(Math.min(info.context_length, 200_000) * 0.7 * 3.2);
      } catch { /* keep the default */ }
    }
    return this.model;
  }

  /** Full model records from OpenRouter (cached 10 minutes, shared by all bots). */
  async modelInfo() {
    const c = OpenRouterProvider.cache;
    if (c.data && Date.now() - c.at < 600_000 && c.url === this.baseUrl) return c.data;
    const res = await this._fetch('/models');
    if (!res.ok) throw tag(Object.assign(new Error(`OpenRouter model list failed (${res.status})`), { status: res.status }), 'http');
    const data = (await res.json()).data || [];
    Object.assign(c, { data, at: Date.now(), url: this.baseUrl });
    return data;
  }

  /** Models that can call tools (the bots act only through tools), sorted by id. */
  async listModels() {
    const data = await this.modelInfo();
    return data
      .filter((m) => !Array.isArray(m.supported_parameters) || m.supported_parameters.includes('tools'))
      .map((m) => m.id)
      .filter((id) => !/embed/i.test(id))
      .sort();
  }

  async chat(opts) {
    try {
      const out = await super.chat(opts);
      out.raw = { ...out.raw, provider: 'openrouter' };
      return out;
    } catch (err) {
      throw tag(err);
    }
  }

  async test() {
    let model;
    try {
      model = await this.resolveModel();
      await this.client.chat.completions.create({ model, max_tokens: 400, messages: [{ role: 'user', content: 'Reply with just the word OK.' }] });
    } catch (err) { throw tag(err); }
    return `Connected to OpenRouter model ${model}. ${await this.spendNote()}`;
  }

  /** "Used $x of $y" from the key's own info, or a warning when the key has no spending limit. */
  async spendNote() {
    try {
      const res = await this._fetch('/key');
      if (!res.ok) return '';
      const d = (await res.json()).data || {};
      const used = typeof d.usage === 'number' ? `$${d.usage.toFixed(2)}` : 'unknown';
      if (d.limit == null) return `Spent so far: ${used}. Warning: this key has no credit limit; set one on openrouter.ai (Keys) to cap spending.`;
      const left = typeof d.limit_remaining === 'number' ? `, $${d.limit_remaining.toFixed(2)} left` : '';
      return `Spent ${used} of the key's $${Number(d.limit).toFixed(2)} limit${left}.`;
    } catch { return ''; }
  }

  static describeError(err) {
    if (err?.llmProvider !== 'openrouter') return null;
    if (err.kind === 'nokey' || err.kind === 'nomodel') return err.message;
    const detail = err?.error?.message || err?.error?.error?.message || err?.message || '';
    const code = err?.cause?.code || err?.code;
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || /fetch failed|Connection error/i.test(String(err?.message))) return 'Cannot reach OpenRouter (network problem).';
    switch (err?.status) {
      case 401: return 'OpenRouter rejected the API key (401). Check it in Settings.';
      case 402: return 'OpenRouter: out of credits or over the key\'s limit (402). Add credits or raise the limit on openrouter.ai.';
      case 403: return `OpenRouter refused the request (403, often a moderation block): ${detail}`;
      case 404: return `OpenRouter model not found or not available (404). Check the model id in Settings. ${detail}`;
      case 408: return 'OpenRouter request timed out (408).';
      case 429: return 'OpenRouter rate limit hit (429). Free models have low limits.';
      case 502: case 503: return `OpenRouter: the model's provider is down or overloaded (${err.status}). Try again or pick another model.`;
      default: return err?.status ? `OpenRouter error ${err.status}: ${detail}` : null;
    }
  }

  static isRetryable(err) {
    if (err?.kind === 'nokey' || err?.kind === 'nomodel') return false;
    return ![400, 401, 402, 403, 404].includes(err?.status);
  }
}

OpenRouterProvider.cache = { data: null, at: 0, url: '' };

function tag(err, kind) {
  if (err && typeof err === 'object') {
    err.llmProvider = 'openrouter';
    if (kind) err.kind = kind;
  }
  return err;
}
