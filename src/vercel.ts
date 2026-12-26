import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.ts';
import { openDb } from './db/index.ts';
import { seed } from './db/seed.ts';
import { createApp } from './http/app.ts';

/** Serverless entry point: one Express app per warm instance. */
let ready: Promise<ReturnType<typeof createApp>> | undefined;

async function boot() {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is not set. Serverless hosting needs a Postgres database.');
  const db = await openDb();
  await seed(db);
  return createApp(db);
}

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    ready ??= boot();
    (await ready)(req, res);
  } catch (e) {
    ready = undefined; // Let the next request try again instead of keeping a failed start.
    console.error('start failed', e);
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'STARTING', message: 'Twiggy is not ready. Try again in a moment.' } }));
  }
}
