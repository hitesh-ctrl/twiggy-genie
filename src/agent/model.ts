import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel } from 'ai';
import type { LanguageModelV4, LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { config } from '../config.ts';

/** USD per 1M input and output tokens. Models that are not listed report no cost. */
const PRICES: Record<string, [number, number]> = {
  // https://console.groq.com/docs/models, read on 26 December 2026.
  'openai/gpt-oss-120b': [0.33, 0.71],
  'openai/gpt-oss-20b': [0.17, 0.36],
  'qwen/qwen3.8-27b': [0.8, 4],
  // https://aistudio.google.com/docs/pricing, read on 26 December 2026. The price doubles on 1 January 2027.
  'gemini-3.8-flash': [0.75, 3.75],
  'gemini-3.5-flash-lite': [0.3, 2.5],
};

const PROVIDERS: Record<string, { keyName: string; create(model: string): Promise<unknown> }> = {
  groq: {
    keyName: 'GROQ_API_KEY',
    async create(m) {
      const model = (await import('@ai-sdk/groq')).groq(m);
      // Picking a dish needs little reasoning, and reasoning tokens count toward the rate limit.
      if (!m.includes('gpt-oss')) return model;
      return wrapLanguageModel({ model, middleware: defaultSettingsMiddleware({ settings: { providerOptions: { groq: { reasoningEffort: 'low' } } } }) });
    },
  },
  google: { keyName: 'GOOGLE_GENERATIVE_AI_API_KEY', create: async (m) => (await import('@ai-sdk/google')).google(m) },
  /** Any OpenAI-compatible server: OpenRouter, Ollama and so on. */
  compatible: {
    keyName: 'LLM_API_KEY',
    create: async (m) => (await import('@ai-sdk/openai-compatible')).createOpenAICompatible({
      name: 'compatible', baseURL: config.llm.baseUrl, apiKey: process.env.LLM_API_KEY, includeUsage: true,
    })(m),
  },
};

/** LLM_MODELS is "provider:model" entries in order of preference. Entries without a key are skipped. */
function candidates() {
  return config.llm.models.split(',').map((entry) => {
    const [name = '', ...rest] = entry.trim().split(':');
    const provider = PROVIDERS[name];
    if (!provider) throw new Error(`Unknown provider "${name}" in LLM_MODELS. Use one of: ${Object.keys(PROVIDERS).join(', ')}.`);
    return { provider, model: rest.join(':') };
  });
}
const usable = () => candidates().filter((c) => process.env[c.provider.keyName]);

export function modelInfo() {
  const ready = usable();
  return { ready: ready.length > 0, models: ready.map((c) => c.model), keyName: candidates()[0]!.provider.keyName };
}

export async function loadModel(): Promise<LanguageModel> {
  const list = usable();
  if (!list.length) throw new Error('No API key is set for any model in LLM_MODELS.');
  return withFallback((await Promise.all(list.map((c) => c.provider.create(c.model)))) as LanguageModelV4[]);
}

interface CallError { statusCode?: number; responseHeaders?: Record<string, string>; message?: string }
/** Busy, over quota, or a malformed tool call from the model. Another model can answer all three. */
const canRetry = (e: CallError) => [408, 413, 429, 498, 500, 502, 503].includes(e.statusCode ?? 0) || /tool_use_failed|failed to call a function|tool call validation/i.test(e.message ?? '');

/**
 * Free tiers allow few requests per minute, per model. So a busy model hands over to the next one.
 * If all are busy, the call waits for the first to be free again, for maxWaitMs in total.
 */
export function withFallback(models: LanguageModelV4[], maxWaitMs = config.llm.maxWaitSeconds * 1000): LanguageModelV4 {
  async function attempt<T>(options: LanguageModelV4CallOptions, run: (m: LanguageModelV4) => PromiseLike<T>): Promise<T> {
    const deadline = Date.now() + maxWaitMs;
    const freeAt = new Map(models.map((m) => [m, 0]));
    for (;;) {
      let last: unknown;
      for (const m of models) {
        if (freeAt.get(m)! > Date.now()) continue;
        try {
          return await run(m);
        } catch (e) {
          last = e;
          const err = e as CallError;
          if (options.abortSignal?.aborted || !canRetry(err)) throw e;
          const seconds = Number(err.responseHeaders?.['retry-after'] ?? 5); // 5 seconds if the provider does not say
          freeAt.set(m, Date.now() + (Number.isFinite(seconds) ? seconds : 5) * 1000 + 250);
        }
      }
      const next = Math.min(...freeAt.values());
      if (next > deadline) throw last;
      await new Promise((r) => setTimeout(r, Math.max(0, next - Date.now())));
    }
  }
  const first = models[0]!;
  return {
    specificationVersion: 'v4',
    provider: first.provider,
    modelId: first.modelId,
    supportedUrls: first.supportedUrls,
    doGenerate: (o) => attempt(o, (m) => m.doGenerate(o)),
    doStream: (o) => attempt(o, (m) => m.doStream(o)),
  };
}

/** Null when a price is unknown, so a report never shows an invented cost. */
export function costUsd(model: string, inputTokens: number, outputTokens: number): number | null {
  const p = PRICES[model];
  return p ? (inputTokens * p[0] + outputTokens * p[1]) / 1e6 : null;
}
