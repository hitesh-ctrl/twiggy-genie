const env = process.env;
const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  port: num(env.PORT, 8787),
  /** Postgres URL. Empty means an embedded Postgres (PGlite), so the project runs with no setup. */
  databaseUrl: env.DATABASE_URL ?? '',
  /** Folder for the embedded database, or "memory" for a throwaway one. */
  pgliteDir: env.PGLITE_DIR ?? '.pgdata',
  production: env.NODE_ENV === 'production',

  /** The brief requires a public test-token endpoint. Turn it off after judging. */
  evalTokenEnabled: env.EVAL_TOKEN_ENABLED !== 'false',
  tokenTtlDays: num(env.TOKEN_TTL_DAYS, 30),

  /** Totals strictly above this need a second, separate confirmation. */
  highValueLimit: num(env.HIGH_VALUE_LIMIT, 2000),
  confirmationTtlSeconds: num(env.CONFIRMATION_TTL_SECONDS, 600),

  /** One simulated minute lasts 60/simSpeed real seconds. 60 means 1 minute = 1 second. */
  simSpeed: num(env.SIM_SPEED, 20),

  /** Kept under the hosting limit for one request. The browser reconnects. */
  eventStreamSeconds: num(env.EVENT_STREAM_SECONDS, 50),

  llm: {
    /** Tried in order. A model that is busy or over its free quota hands over to the next. */
    models: env.LLM_MODELS || 'groq:openai/gpt-oss-120b,groq:qwen/qwen3.8-27b,google:gemini-3.5-flash-lite,groq:openai/gpt-oss-20b,google:gemini-3.8-flash',
    /** Only for "compatible:" models. */
    baseUrl: env.LLM_BASE_URL ?? '',
    maxSteps: num(env.LLM_MAX_STEPS, 8),
    maxWaitSeconds: num(env.LLM_MAX_WAIT_SECONDS, 20),
  },
};
