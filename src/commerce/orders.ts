import { randomBytes, randomUUID } from 'node:crypto';
import type { Db, Queryable } from '../db/index.ts';
import { config } from '../config.ts';
import { AppError } from '../errors.ts';
import { clearCart, fingerprint, lockCart, readCart } from './cart.ts';
import type { User } from './users.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof STATUSES)[number];

interface OrderRow extends Record<string, unknown> {
  id: string; user_id: string; restaurant_id: string; restaurant_name: string; address: string; total: number;
  prep_minutes: number; travel_minutes: number; status: OrderStatus; placed_at: Date; next_status_at: Date | null;
}

/** Simulated minutes after placement at which each status starts. */
export function schedule(prep: number, travel: number): { status: OrderStatus; minute: number }[] {
  return [
    { status: 'PLACED', minute: 0 },
    { status: 'ACCEPTED', minute: Math.min(2, prep / 4) },
    { status: 'PREPARING', minute: Math.min(4, prep / 2) },
    { status: 'OUT_FOR_DELIVERY', minute: prep },
    { status: 'DELIVERED', minute: prep + travel },
  ];
}
const simMs = (minutes: number) => (minutes * 60_000) / config.simSpeed;

export async function previewOrder(db: Db, user: User, budget?: number) {
  const cart = await readCart(db, user);
  if (!cart.items.length) throw new AppError('CART_EMPTY', 'The cart is empty. Add a dish before previewing.', 409);
  if (cart.problems.length) throw new AppError('CART_BLOCKED', `This cart cannot be ordered. ${cart.problems.join(' ')}`, 422, { problems: cart.problems });
  const id = `cnf_${randomBytes(18).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + config.confirmationTtlSeconds * 1000);
  await db.query('INSERT INTO confirmations (id, user_id, cart_fingerprint, total, expires_at) VALUES ($1,$2,$3,$4,$5)', [
    id, user.id, fingerprint(cart, user), cart.total, expiresAt,
  ]);
  const limit = budget ?? user.profile.budget;
  const warnings: string[] = [];
  if (cart.total > limit) warnings.push(`The total ₹${cart.total} is over the budget of ₹${limit}.`);
  if (cart.needs_extra_confirmation) warnings.push(`The total is above ₹${config.highValueLimit}, so the user must confirm twice.`);
  return {
    confirmation_id: id,
    expires_at: expiresAt.toISOString(),
    cart,
    address: user.profile.address,
    over_budget: cart.total > limit,
    requires_high_value_confirmation: cart.needs_extra_confirmation,
    warnings,
  };
}

export async function placeOrder(db: Db, user: User, confirmationId: string, confirmHighValue = false) {
  const orderId = await db.tx(async (q) => {
    await lockCart(q, user.id);
    const [c] = await q.query<{ cart_fingerprint: string; expires_at: Date; order_id: string | null }>(
      'SELECT cart_fingerprint, expires_at, order_id FROM confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE', [confirmationId, user.id],
    );
    if (!c) throw new AppError('INVALID_CONFIRMATION', 'Unknown confirmation id. Call preview_order, show the user the preview, and use the id it returns.', 422);
    if (c.order_id) throw new AppError('CONFIRMATION_USED', `This confirmation was already used for order ${c.order_id}.`, 409, { order_id: c.order_id });
    if (c.expires_at.getTime() <= Date.now()) throw new AppError('CONFIRMATION_EXPIRED', 'This confirmation has expired. Preview the order again.', 422);
    const cart = await readCart(q, user);
    if (!cart.restaurant || fingerprint(cart, user) !== c.cart_fingerprint) {
      throw new AppError('CART_CHANGED', 'The cart changed after the preview. Preview it again and ask the user again.', 409);
    }
    if (cart.problems.length) throw new AppError('CART_BLOCKED', `This cart cannot be ordered. ${cart.problems.join(' ')}`, 422);
    if (cart.needs_extra_confirmation && !confirmHighValue) {
      throw new AppError('HIGH_VALUE_CONFIRMATION_REQUIRED', `The total ₹${cart.total} is above ₹${config.highValueLimit}. Ask the user a second time, then retry with confirm_high_value true.`, 409, { total: cart.total });
    }
    const id = `ord_${randomUUID().slice(0, 13).replace('-', '')}`;
    const next = schedule(cart.prep_minutes, cart.travel_minutes)[1]!;
    const placedAt = new Date();
    await q.query(
      `INSERT INTO orders (id, user_id, restaurant_id, restaurant_name, address, total, prep_minutes, travel_minutes, status, placed_at, next_status_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PLACED',$9,$10)`,
      [id, user.id, cart.restaurant.restaurant_id, cart.restaurant.name, user.profile.address, cart.total, cart.prep_minutes, cart.travel_minutes, placedAt, new Date(placedAt.getTime() + simMs(next.minute))],
    );
    for (const i of cart.items) {
      await q.query('INSERT INTO order_items (order_id, dish_id, added_by, name, unit_price, quantity) VALUES ($1,$2,$3,$4,$5,$6)', [id, i.dish_id, i.added_by, i.name, i.unit_price, i.quantity]);
    }
    await q.query("INSERT INTO order_events (order_id, status, at) VALUES ($1,'PLACED',$2)", [id, placedAt]);
    await q.query('UPDATE confirmations SET order_id = $2 WHERE id = $1', [confirmationId, id]);
    await clearCart(q, user.id);
    return id;
  });
  return getOrder(db, user.id, orderId);
}

export async function getOrder(q: Db, userId: string, orderId?: string) {
  await advanceDueOrders(q, userId);
  const [o] = orderId
    ? await q.query<OrderRow>('SELECT * FROM orders WHERE id = $1 AND user_id = $2', [orderId, userId])
    : await q.query<OrderRow>('SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1', [userId]);
  if (!o) throw new AppError('ORDER_NOT_FOUND', orderId ? `You have no order "${orderId}".` : 'You have no orders yet.', 404);
  const items = await q.query<{ dish_id: string; name: string; quantity: number; unit_price: number; added_by: string }>(
    'SELECT dish_id, name, quantity, unit_price, added_by FROM order_items WHERE order_id = $1 ORDER BY name', [o.id]);
  const events = await q.query<{ status: OrderStatus; at: Date }>('SELECT status, at FROM order_events WHERE order_id = $1 ORDER BY at', [o.id]);
  const elapsed = ((Date.now() - o.placed_at.getTime()) / 60_000) * config.simSpeed;
  const finished = o.status === 'DELIVERED' || o.status === 'CANCELLED';
  return {
    order_id: o.id,
    status: o.status,
    restaurant: { restaurant_id: o.restaurant_id, name: o.restaurant_name },
    items,
    total: o.total,
    address: o.address,
    placed_at: o.placed_at.toISOString(),
    eta_minutes: finished ? 0 : Math.max(1, Math.ceil(o.prep_minutes + o.travel_minutes - elapsed)),
    can_cancel: canCancel(o.status),
    history: events.map((e) => ({ status: e.status, at: e.at.toISOString() })),
  };
}
export type OrderView = Awaited<ReturnType<typeof getOrder>>;

const canCancel = (s: OrderStatus) => s === 'PLACED' || s === 'ACCEPTED';

export async function listOrders(db: Db, userId: string, limit = 10) {
  const rows = await db.query<{ id: string }>('SELECT id FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT $2', [userId, limit]);
  return Promise.all(rows.map((r) => getOrder(db, userId, r.id)));
}

export async function cancelOrder(db: Db, user: User, orderId: string) {
  await advanceDueOrders(db, user.id);
  await db.tx(async (q) => {
    const [o] = await q.query<OrderRow>('SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE', [orderId, user.id]);
    if (!o) throw new AppError('ORDER_NOT_FOUND', `You have no order "${orderId}".`, 404);
    if (o.status === 'CANCELLED') throw new AppError('ALREADY_CANCELLED', 'This order is already cancelled.', 409);
    if (!canCancel(o.status)) throw new AppError('TOO_LATE_TO_CANCEL', `This order is ${o.status.toLowerCase().replaceAll('_', ' ')}. Orders can be cancelled only until the kitchen starts preparing them.`, 409);
    await q.query("UPDATE orders SET status = 'CANCELLED', next_status_at = NULL WHERE id = $1", [orderId]);
    await q.query("INSERT INTO order_events (order_id, status) VALUES ($1,'CANCELLED')", [orderId]);
  });
  return getOrder(db, user.id, orderId);
}

/**
 * The simulator. Each order stores when its next status is due, and every read first applies the
 * steps that have come due. The status is therefore a function of time: it needs no background
 * process, survives restarts, and works on serverless hosting.
 */
export async function advanceDueOrders(db: Db, userId: string): Promise<void> {
  const now = new Date();
  const due = await db.query('SELECT 1 FROM orders WHERE user_id = $1 AND next_status_at <= $2 LIMIT 1', [userId, now]);
  if (!due.length) return;
  await db.tx(async (q) => {
    const orders = await q.query<OrderRow>('SELECT * FROM orders WHERE user_id = $1 AND next_status_at <= $2 FOR UPDATE', [userId, now]);
    for (const o of orders) {
      const steps = schedule(o.prep_minutes, o.travel_minutes).map((s) => ({ ...s, at: new Date(o.placed_at.getTime() + simMs(s.minute)) }));
      const from = steps.findIndex((s) => s.status === o.status) + 1;
      const passed = steps.slice(from).filter((s) => s.at <= now);
      for (const s of passed) await q.query('INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3)', [o.id, s.status, s.at]);
      const status = passed.at(-1)?.status ?? o.status;
      await q.query('UPDATE orders SET status = $2, next_status_at = $3 WHERE id = $1', [o.id, status, steps[from + passed.length]?.at ?? null]);
    }
  });
}

/** What this user tends to order, for "the usual". Dishes that no longer fit their rules are filtered by the caller. */
export async function orderHabits(db: Queryable, userId: string) {
  return db.query<{ restaurant_id: string; restaurant_name: string; dish_id: string; dish_name: string; times: number }>(
    `SELECT o.restaurant_id, o.restaurant_name, i.dish_id, i.name AS dish_name, count(*)::int AS times
     FROM orders o JOIN order_items i ON i.order_id = o.id
     WHERE o.user_id = $1 AND o.status <> 'CANCELLED'
     GROUP BY 1,2,3,4 ORDER BY times DESC, max(o.placed_at) DESC LIMIT 5`, [userId]);
}
