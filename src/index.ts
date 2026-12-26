import { config } from './config.ts';
import { openDb } from './db/index.ts';
import { seed } from './db/seed.ts';
import { createApp } from './http/app.ts';
import { modelInfo } from './agent/model.ts';

const db = await openDb();
await seed(db);

const server = createApp(db).listen(config.port, () => {
  const m = modelInfo();
  console.log(`Twiggy is running at http://localhost:${config.port} (MCP at /mcp)`);
  console.log(m.ready ? `Genie uses ${m.models.join(', then ')}` : `Genie chat is off until ${m.keyName} is set. The API and MCP server work without it.`);
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    server.closeAllConnections();
    void db.close().finally(() => process.exit(0));
  });
}
