import type { Express, Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Db } from '../db/index.ts';
import { userForToken } from '../commerce/users.ts';
import { createMcpServer } from './server.ts';

const rpcError = (res: Response, status: number, message: string) => res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });

/** Streamable HTTP at /mcp. Stateless: each request carries its own bearer token and gets its own server. */
export function mountMcp(app: Express, db: Db) {
  app.use('/mcp', (req, res, next) => {
    // Browser clients such as MCP Inspector need CORS. Access rests on the bearer token, never on cookies.
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
      'Access-Control-Expose-Headers': 'WWW-Authenticate',
    });
    if (req.method === 'OPTIONS') return void res.sendStatus(204);
    next();
  });
  app.post('/mcp', async (req: Request, res: Response) => {
    const token = /^Bearer (.+)$/i.exec(req.get('authorization') ?? '')?.[1]?.trim();
    const user = await userForToken(db, token);
    if (!user) {
      res.set('WWW-Authenticate', 'Bearer realm="twiggy", error="invalid_token"');
      return void rpcError(res, 401, 'Missing or invalid bearer token. Create one in Twiggy under "Connect an assistant".');
    }
    const server = createMcpServer(db, user);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => void server.close());
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('mcp request failed', e);
      if (!res.headersSent) rpcError(res, 500, 'Internal error');
    }
  });
  app.all('/mcp', (_req, res) => void rpcError(res.set('Allow', 'POST'), 405, 'Use POST. This server is stateless.'));
}
