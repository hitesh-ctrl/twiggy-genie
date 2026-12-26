import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import type { Db } from '../db/index.ts';
import { config } from '../config.ts';
import { AppError } from '../errors.ts';
import { chat } from '../agent/genie.ts';
import { loadModel, modelInfo } from '../agent/model.ts';
import { dayPart } from '../agent/prompt.ts';
import { addToCart, cartOwner, clearCart, lockCart, readCart, setQuantity, shareCart } from '../commerce/cart.ts';
import { getMenu, searchRestaurants } from '../commerce/catalog.ts';
import { cancelOrder, getOrder, listOrders, placeOrder, previewOrder } from '../commerce/orders.ts';
import { DIETS } from '../commerce/policy.ts';
import { createUser, getUser, issueToken, listCities, login, revokeMcpTokens, revokeToken, updateProfile, userForToken, type User } from '../commerce/users.ts';
import { mountMcp } from '../mcp/http.ts';
import { safeHabits } from '../mcp/server.ts';

const COOKIE = 'twiggy_session';
const DAY = 86_400;

const diet = z.preprocess((v) => (typeof v === 'string' ? v.toLowerCase().replace(/[\s_-]/g, '').replace(/^vegetarian$/, 'veg') : v), z.enum(DIETS));
const fields = {
  diet,
  allergens: z.array(z.string().trim().min(1).max(40)).max(30),
  city: z.string().trim().min(1).max(60),
  address: z.string().trim().max(300),
  budget: z.coerce.number().int().min(1).max(100_000),
};
const profile = z.object({ ...fields, allergens: fields.allergens.default([]), address: fields.address.optional(), budget: fields.budget.default(500) });
const profilePatch = z.object(fields).partial();
const signup = profile.extend({ name: z.string().trim().min(1).max(60), email: z.email().max(200), password: z.string().min(8).max(200) });
const quantity = z.number().int().min(1).max(20);
const flag = z.enum(['true', 'false']).transform((v) => v === 'true').optional();
const n = z.coerce.number().min(0).optional();
const search = z.object({
  query: z.string().max(200).optional(), cuisine: z.string().max(60).optional(), veg_only: flag, include_closed: flag,
  min_price: n, max_price: n, min_rating: n, min_spice: n, max_spice: n, max_eta_minutes: n,
  sort_by: z.enum(['best_match', 'rating', 'price', 'eta']).optional(), limit: z.coerce.number().int().min(1).max(20).optional(),
});

export interface AppOptions { model?: () => Promise<LanguageModel> }

export function createApp(db: Db, opts: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; frame-ancestors 'none'",
    });
    next();
  });
  app.use(express.json({ limit: '200kb' }));

  const limit = (max: number, key?: (req: Request) => string) =>
    rateLimit({
      windowMs: 60_000, limit: max, standardHeaders: true, legacyHeaders: false, ...(key ? { keyGenerator: key } : {}),
      message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again in a minute.' } },
    });

  const bearer = (req: Request) => /^Bearer (.+)$/i.exec(req.get('authorization') ?? '')?.[1]?.trim();
  const cookie = (req: Request) => new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.get('cookie') ?? '')?.[1];
  const me = (res: Response) => res.locals.user as User;
  async function auth(req: Request, res: Response, next: NextFunction) {
    const user = await userForToken(db, bearer(req) ?? cookie(req));
    if (!user) throw new AppError('UNAUTHENTICATED', 'Log in first.', 401);
    res.locals.user = user;
    next();
  }
  async function startSession(res: Response, user: User) {
    const token = await issueToken(db, user.id, 'session', config.tokenTtlDays * DAY);
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: config.production, maxAge: config.tokenTtlDays * DAY * 1000, path: '/' });
  }

  mountMcp(app, db);

  app.get('/api/health', async (_req, res) => {
    const [r] = await db.query<{ dishes: number }>('SELECT count(*)::int AS dishes FROM dishes');
    res.json({ ok: true, dishes: r!.dishes });
  });
  app.get('/api/meta', async (_req, res) => {
    const { models, ready } = modelInfo();
    res.json({ cities: (await listCities(db)).map((c) => c.city), day_part: dayPart(), genie: { models, ready: ready || Boolean(opts.model) }, high_value_limit: config.highValueLimit });
  });

  // Required by the brief: a fresh, isolated user per call.
  app.post('/api/eval/token', limit(300), async (req, res) => {
    if (!config.evalTokenEnabled) throw new AppError('NOT_FOUND', 'Not found.', 404);
    const user = await createUser(db, { name: 'Test user', isEval: true, profile: profile.parse(req.body) });
    res.json({ token: await issueToken(db, user.id, 'eval', DAY) });
  });

  app.post('/api/auth/signup', limit(20), async (req, res) => {
    const { name, email, password, ...rest } = signup.parse(req.body);
    const user = await createUser(db, { name, email, password, profile: rest });
    await startSession(res, user);
    res.status(201).json(user);
  });
  app.post('/api/auth/login', limit(20), async (req, res) => {
    const body = z.object({ email: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    const user = await login(db, body.email, body.password);
    await startSession(res, user);
    res.json(user);
  });
  app.post('/api/auth/logout', async (req, res) => {
    const token = cookie(req);
    if (token) await revokeToken(db, token);
    res.clearCookie(COOKIE, { path: '/' }).json({ ok: true });
  });

  app.get('/api/me', auth, async (_req, res) => res.json({ ...me(res), usuals: await safeHabits(db, me(res)) }));
  app.patch('/api/me', auth, async (req, res) => res.json(await updateProfile(db, me(res).id, profilePatch.parse(req.body))));
  app.post('/api/me/mcp-token', auth, limit(10), async (_req, res) => {
    await revokeMcpTokens(db, me(res).id);
    res.json({ token: await issueToken(db, me(res).id, 'mcp', config.tokenTtlDays * DAY), expires_in_days: config.tokenTtlDays });
  });

  app.get('/api/restaurants', auth, async (req, res) => res.json(await searchRestaurants(db, me(res), search.parse(req.query))));
  app.get('/api/restaurants/:id/menu', auth, async (req, res) => res.json(await getMenu(db, me(res), String(req.params.id))));

  app.get('/api/cart', auth, async (_req, res) => res.json(await readCart(db, me(res))));
  app.post('/api/cart/items', auth, async (req, res) => {
    const body = z.object({ dish_id: z.string(), quantity: quantity.default(1), replace_cart: z.boolean().optional() }).parse(req.body);
    res.json(await addToCart(db, me(res), body));
  });
  app.patch('/api/cart/items/:dishId', auth, async (req, res) => {
    const body = z.object({ quantity: z.number().int().min(0).max(20) }).parse(req.body);
    res.json(await setQuantity(db, me(res), String(req.params.dishId), body.quantity));
  });
  app.delete('/api/cart', auth, async (_req, res) => {
    await db.tx(async (q) => {
      await lockCart(q, me(res).id);
      await clearCart(q, me(res).id);
    });
    res.json(await readCart(db, me(res)));
  });

  app.post('/api/orders/preview', auth, async (_req, res) => res.json(await previewOrder(db, me(res))));
  app.post('/api/orders', auth, async (req, res) => {
    const body = z.object({ confirmation_id: z.string(), confirm_high_value: z.boolean().optional() }).parse(req.body);
    res.status(201).json(await placeOrder(db, me(res), body.confirmation_id, body.confirm_high_value));
  });
  app.get('/api/orders', auth, async (_req, res) => res.json(await listOrders(db, me(res).id)));
  app.get('/api/orders/:id', auth, async (req, res) => res.json(await getOrder(db, me(res).id, String(req.params.id))));
  app.post('/api/orders/:id/cancel', auth, async (req, res) => res.json(await cancelOrder(db, me(res), String(req.params.id))));

  // Group orders: the link lets friends add dishes to one cart. It gives no other access.
  app.post('/api/cart/share', auth, async (_req, res) => res.json({ share_token: await shareCart(db, me(res)) }));
  app.get('/api/group/:token', limit(120), async (req, res) => {
    const row = await cartOwner(db, String(req.params.token));
    const owner = await getUser(db, row.user_id);
    const { restaurant, dishes } = await getMenu(db, owner, row.restaurant_id);
    const cart = await readCart(db, owner);
    res.json({
      host: owner.name.split(' ')[0],
      restaurant: { name: restaurant.name },
      // The host's diet and allergens are private, so blocked dishes are left out without a reason.
      dishes: dishes.filter((d) => d.can_order).map(({ dish_id, name, price, veg_type, spice_level }) => ({ dish_id, name, price, veg_type, spice_level })),
      items: cart.items.map((i) => ({ name: i.name, quantity: i.quantity, added_by: i.added_by || owner.name.split(' ')[0] })),
      total: cart.total,
    });
  });
  app.post('/api/group/:token/items', limit(60), async (req, res) => {
    const body = z.object({ dish_id: z.string(), quantity: quantity.default(1), name: z.string().trim().min(1).max(30) }).parse(req.body);
    const row = await cartOwner(db, String(req.params.token));
    const owner = await getUser(db, row.user_id);
    try {
      const cart = await addToCart(db, owner, { dish_id: body.dish_id, restaurant_id: row.restaurant_id, quantity: body.quantity, added_by: body.name });
      res.json({ ok: true, total: cart.total });
    } catch (e) {
      if (e instanceof AppError && ['ALLERGEN_BLOCKED', 'DIET_BLOCKED'].includes(e.code)) throw new AppError('NOT_AVAILABLE', 'That dish is not available for this group order.', 422);
      throw e;
    }
  });

  const sse = (res: Response) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }).flushHeaders();
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 20_000);
    res.on('close', () => clearInterval(beat));
    return (data: unknown) => void (res.writableEnded || res.write(`data: ${JSON.stringify(data)}\n\n`));
  };

  // Live order and group-cart updates. It reads the database instead of listening in memory, because
  // on serverless hosting the change may have been made by another instance. The browser opens this
  // only while something can change, and reconnects by itself when the stream ends.
  app.get('/api/events', auth, async (_req, res) => {
    const send = sse(res);
    const user = me(res);
    const sent = new Map<string, string>();
    const sendIfNew = (type: 'order' | 'cart', id: string, state: string, data: unknown) => {
      if (sent.get(id) !== state) send({ type, [type]: data });
      sent.set(id, state);
    };
    const end = Date.now() + config.eventStreamSeconds * 1000;
    while (!res.destroyed && Date.now() < end) {
      const cart = await readCart(db, user);
      sendIfNew('cart', 'cart', JSON.stringify(cart.items), cart);
      for (const o of await listOrders(db, user.id, 3)) sendIfNew('order', o.order_id, `${o.status} ${o.eta_minutes}`, o);
      await new Promise((r) => setTimeout(r, 2000));
    }
    res.end();
  });

  const busy = new Set<string>();
  app.post('/api/chat', auth, limit(30, (req) => bearer(req) ?? cookie(req) ?? 'anonymous'), async (req, res) => {
    const body = z.object({ message: z.string().trim().min(1).max(2000), conversation_id: z.string().optional() }).parse(req.body);
    const user = me(res);
    if (busy.has(user.id)) throw new AppError('BUSY', 'Genie is still answering your last message.', 409);
    busy.add(user.id);
    const stop = new AbortController();
    res.on('close', () => stop.abort());
    try {
      if (body.conversation_id) {
        const [c] = await db.query('SELECT 1 FROM conversations WHERE id = $1 AND user_id = $2', [body.conversation_id, user.id]);
        if (!c) throw new AppError('CONVERSATION_NOT_FOUND', 'Conversation not found.', 404);
      }
      await chat({
        db, user, message: body.message, conversationId: body.conversation_id, signal: stop.signal, emit: sse(res),
        model: opts.model ?? loadModel,
      });
      res.end();
    } finally {
      busy.delete(user.id);
    }
  });
  app.get('/api/chat/latest', auth, async (_req, res) => {
    const [c] = await db.query('SELECT id, transcript FROM conversations WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 1', [me(res).id]);
    res.json(c ?? null);
  });

  app.use('/api', () => {
    throw new AppError('NOT_FOUND', 'Not found.', 404);
  });

  const dist = fileURLToPath(new URL('../../web/dist', import.meta.url));
  if (existsSync(dist)) {
    app.use(express.static(dist, { index: false }));
    app.get('/{*path}', (_req, res) => res.sendFile('index.html', { root: dist }));
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return void res.end();
    if (err instanceof AppError) return void res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.details } });
    if (err instanceof z.ZodError) {
      const issue = err.issues[0]!;
      return void res.status(400).json({ error: { code: 'INVALID_INPUT', message: `${issue.path.join('.') || 'body'}: ${issue.message}` } });
    }
    const status = (err as { status?: number }).status;
    if (status && status < 500) return void res.status(status).json({ error: { code: 'BAD_REQUEST', message: 'The request could not be read.' } });
    console.error(err);
    res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong. Try again.' } });
  });
  return app;
}

