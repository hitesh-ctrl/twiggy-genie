import { createHash, randomBytes } from 'node:crypto';
import type { Db, Queryable } from '../db/index.ts';
import { config } from '../config.ts';
import { AppError } from '../errors.ts';
import { loadDishes, rulesFor, type CatalogRow } from './catalog.ts';
import { distanceKm, travelMinutes } from './geo.ts';
import { canonicalAllergens, strictestDiet, violations, type Diet, type Rules, type VegType } from './policy.ts';
import type { User } from './users.ts';

export const MAX_PER_DISH = 20;

interface CartRow { restaurant_id: string | null; extra_allergens: string[]; extra_diet: Diet | null; share_token: string | null }
interface ItemRow { dish_id: string; added_by: string; quantity: number }

export interface CartView {
  restaurant: { restaurant_id: string; name: string; is_open: boolean } | null;
  items: { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; spice_level: number; veg_type: VegType; allergens: string[]; added_by: string }[];
  item_count: number;
  total: number;
  eta_minutes: number | null;
  prep_minutes: number;
  travel_minutes: number;
  /** Anything here blocks the order. */
  problems: string[];
  needs_extra_confirmation: boolean;
}

/** Creates the cart if needed and locks it, so concurrent edits and order placement run one at a time. */
export async function lockCart(q: Queryable, userId: string): Promise<CartRow> {
  await q.query('INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  const [cart] = await q.query<CartRow & Record<string, unknown>>('SELECT restaurant_id, extra_allergens, extra_diet, share_token FROM carts WHERE user_id = $1 FOR UPDATE', [userId]);
  return cart!;
}

export async function readCart(q: Queryable, user: User): Promise<CartView> {
  const [cart] = await q.query<CartRow & Record<string, unknown>>('SELECT restaurant_id, extra_allergens, extra_diet, share_token FROM carts WHERE user_id = $1', [user.id]);
  const items = await q.query<ItemRow & Record<string, unknown>>('SELECT dish_id, added_by, quantity FROM cart_items WHERE user_id = $1 ORDER BY added_at, dish_id, added_by', [user.id]);
  const dishes = new Map((await loadDishes(q, items.map((i) => i.dish_id))).map((d) => [d.dish_id, d]));
  const rules = rulesFor(user, { diet: cart?.extra_diet, allergens: cart?.extra_allergens });

  const problems: string[] = [];
  const lines = items.map((i) => {
    const d = dishes.get(i.dish_id)!;
    problems.push(...violations(d, rules).map((v) => v.message));
    return {
      dish_id: d.dish_id, name: d.name, quantity: i.quantity, unit_price: d.price, line_total: d.price * i.quantity,
      spice_level: d.spice_level, veg_type: d.veg_type, allergens: d.allergens, added_by: i.added_by,
    };
  });
  const first = items[0] && dishes.get(items[0].dish_id);
  if (first && !first.is_open) problems.push(`${first.restaurant_name} is closed and cannot take orders.`);
  if (first && first.city !== user.profile.city) problems.push(`${first.restaurant_name} does not deliver to ${user.profile.city}.`);
  const travel = first ? travelMinutes(distanceKm(user.profile, first)) : 0;
  const prep = Math.max(0, ...[...dishes.values()].map((d) => d.prep_minutes));
  const total = lines.reduce((s, l) => s + l.line_total, 0);
  return {
    restaurant: first ? { restaurant_id: first.restaurant_id, name: first.restaurant_name, is_open: first.is_open } : null,
    items: lines,
    item_count: lines.reduce((s, l) => s + l.quantity, 0),
    total,
    eta_minutes: first ? prep + travel : null,
    prep_minutes: prep,
    travel_minutes: travel,
    problems: [...new Set(problems)],
    needs_extra_confirmation: total > config.highValueLimit,
  };
}

/** Throws unless this user may order this dish right now. */
export function assertOrderable(dish: CatalogRow, user: User, rules: Rules) {
  const broken = violations(dish, rules);
  if (broken.length) {
    const code = broken.some((v) => v.code === 'ALLERGEN') ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED';
    throw new AppError(code, `Not added. ${broken.map((v) => v.message).join(' ')} This rule cannot be overridden.`, 422);
  }
  if (dish.city !== user.profile.city) throw new AppError('OUT_OF_AREA', `${dish.restaurant_name} is in ${dish.city} and does not deliver to ${user.profile.city}.`, 422);
  if (!dish.is_open) throw new AppError('RESTAURANT_CLOSED', `${dish.restaurant_name} is closed and cannot take orders.`, 409);
}

export interface AddInput {
  dish_id: string;
  quantity?: number;
  restaurant_id?: string;
  exclude_allergens?: string[];
  diet?: Diet;
  replace_cart?: boolean;
  added_by?: string;
}

export async function addToCart(db: Db, user: User, input: AddInput): Promise<CartView> {
  const quantity = input.quantity ?? 1;
  return db.tx(async (q) => {
    const cart = await lockCart(q, user.id);
    const [dish] = await loadDishes(q, [input.dish_id]);
    if (!dish || (input.restaurant_id && input.restaurant_id !== dish.restaurant_id)) {
      throw new AppError('DISH_NOT_FOUND', `No dish with id "${input.dish_id}"${input.restaurant_id ? ' at that restaurant' : ''}.`, 404);
    }
    const switching = cart.restaurant_id !== null && cart.restaurant_id !== dish.restaurant_id;
    const allergens = canonicalAllergens([...cart.extra_allergens, ...(input.exclude_allergens ?? [])]);
    const diet = strictestDiet(cart.extra_diet ?? 'nonveg', input.diet);
    assertOrderable(dish, user, rulesFor(user, { diet, allergens }));
    if (switching && !input.replace_cart) {
      throw new AppError('DIFFERENT_RESTAURANT', 'The cart holds dishes from another restaurant. One order covers one restaurant. Ask the user, then retry with replace_cart true to start over.', 409);
    }
    if (switching) await q.query('DELETE FROM cart_items WHERE user_id = $1', [user.id]);
    const by = input.added_by ?? '';
    const [now] = await q.query<{ n: number }>('SELECT coalesce(sum(quantity),0)::int AS n FROM cart_items WHERE user_id = $1 AND dish_id = $2', [user.id, dish.dish_id]);
    if (now!.n + quantity > MAX_PER_DISH) throw new AppError('QUANTITY_LIMIT', `At most ${MAX_PER_DISH} of one dish per order.`, 422);
    await q.query(
      `INSERT INTO cart_items (user_id, dish_id, added_by, quantity) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, dish_id, added_by) DO UPDATE SET quantity = cart_items.quantity + $4`,
      [user.id, dish.dish_id, by, quantity],
    );
    await q.query('UPDATE carts SET restaurant_id=$2, extra_allergens=$3, extra_diet=$4, updated_at=now() WHERE user_id=$1', [
      user.id, dish.restaurant_id, allergens, diet === 'nonveg' ? null : diet,
    ]);
    return readCart(q, user);
  });
}

/** Sets the exact quantity of a dish already in the cart. Zero removes it. */
export async function setQuantity(db: Db, user: User, dishId: string, quantity: number): Promise<CartView> {
  return db.tx(async (q) => {
    await lockCart(q, user.id);
    const removed = await q.query<{ added_at: Date }>('DELETE FROM cart_items WHERE user_id = $1 AND dish_id = $2 RETURNING added_at', [user.id, dishId]);
    if (!removed.length) throw new AppError('NOT_IN_CART', `Dish "${dishId}" is not in the cart.`, 404);
    if (quantity > 0) {
      await q.query('INSERT INTO cart_items (user_id, dish_id, quantity, added_at) VALUES ($1,$2,$3,$4)', [user.id, dishId, quantity, removed[0]!.added_at]);
    }
    await resetIfEmpty(q, user.id);
    return readCart(q, user);
  });
}

export async function clearCart(q: Queryable, userId: string) {
  await q.query('DELETE FROM cart_items WHERE user_id = $1', [userId]);
  await resetIfEmpty(q, userId);
}

async function resetIfEmpty(q: Queryable, userId: string) {
  await q.query(
    `UPDATE carts SET updated_at = now(),
       restaurant_id   = CASE WHEN e.empty THEN NULL ELSE restaurant_id END,
       extra_allergens = CASE WHEN e.empty THEN '{}' ELSE extra_allergens END,
       extra_diet      = CASE WHEN e.empty THEN NULL ELSE extra_diet END,
       share_token     = CASE WHEN e.empty THEN NULL ELSE share_token END
     FROM (SELECT NOT EXISTS (SELECT 1 FROM cart_items WHERE user_id = $1) AS empty) e WHERE user_id = $1`,
    [userId],
  );
}

/** Changes whenever what the user would pay for, or where it goes, changes. */
export function fingerprint(cart: CartView, user: User): string {
  const items = cart.items.map((i) => [i.dish_id, i.added_by, i.quantity, i.unit_price]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash('sha256').update(JSON.stringify([cart.restaurant?.restaurant_id, items, cart.total, user.profile.city, user.profile.address])).digest('hex');
}

export async function shareCart(db: Db, user: User): Promise<string> {
  return db.tx(async (q) => {
    const cart = await lockCart(q, user.id);
    if (!cart.restaurant_id) throw new AppError('CART_EMPTY', 'Add one dish first, so friends know which restaurant to order from.', 409);
    if (cart.share_token) return cart.share_token;
    const token = randomBytes(18).toString('base64url');
    await q.query('UPDATE carts SET share_token = $2 WHERE user_id = $1', [user.id, token]);
    return token;
  });
}

export async function cartOwner(q: Queryable, shareToken: string) {
  const [row] = await q.query<{ user_id: string; restaurant_id: string }>('SELECT user_id, restaurant_id FROM carts WHERE share_token = $1', [shareToken]);
  if (!row?.restaurant_id) throw new AppError('LINK_CLOSED', 'This group order has been placed or closed.', 404);
  return row;
}
