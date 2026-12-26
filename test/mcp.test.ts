import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.ts';
import { connect, evalToken, start, type Harness } from './fixture.ts';

let h: Harness;
let mcp: Awaited<ReturnType<typeof connect>>;
const as = async (profile: Record<string, unknown> = {}) => connect(h.url, (await evalToken(h.url, profile)).token);
beforeAll(async () => { h = await start(); });
afterAll(() => h.close());
beforeEach(async () => { mcp = await as(); });

const dishIds = (r: any) => r.restaurants.flatMap((x: any) => x.matching_dishes.map((d: any) => d.dish_id)).sort();

describe('access', () => {
  it('refuses a missing or wrong token', async () => {
    for (const headers of [{}, { Authorization: 'Bearer nope' }]) {
      const r = await fetch(`${h.url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers } as Record<string, string>, body: '{}' });
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toContain('Bearer');
    }
  });
  it('offers every tool in the contract with input and output schemas', async () => {
    const { tools } = await mcp.client.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']));
    expect(tools.every((t) => t.inputSchema && t.outputSchema)).toBe(true);
  });
  it('keeps users apart', async () => {
    const other = await as();
    await mcp.call('add_to_cart', { dish_id: 'd4' });
    const { confirmation_id } = await mcp.call('preview_order');
    expect((await other.call('view_cart')).items).toEqual([]);
    expect(await other.call('place_order', { confirmation_id })).toEqual({ error: 'INVALID_CONFIRMATION' });
    const order = await mcp.call('place_order', { confirmation_id });
    expect(await other.call('track_order', { order_id: order.order_id })).toEqual({ error: 'ORDER_NOT_FOUND' });
    expect(await other.call('cancel_order', { order_id: order.order_id })).toEqual({ error: 'ORDER_NOT_FOUND' });
  });
});

describe('search and menu', () => {
  it('applies price, spice, rating and time limits to dishes', async () => {
    expect(dishIds(await mcp.call('search_restaurants', { max_price: 200, min_spice: 3 }))).toEqual(['d3']);
    const near = await mcp.call('search_restaurants', { query: 'paneer', max_eta_minutes: 20 });
    expect(dishIds(near)).not.toContain('d10');
    expect(dishIds(await mcp.call('search_restaurants', { query: 'paneer', min_rating: 4 }))).toEqual(['d1', 'd11']);
  });
  it('stays in the user\'s city and leaves out closed restaurants', async () => {
    const all = dishIds(await mcp.call('search_restaurants', { limit: 20 }));
    expect(all).not.toContain('d12');
    expect(all).not.toContain('d9');
    expect((await mcp.call('search_restaurants', { query: 'paneer roll' })).notes.join()).toContain('Closed Kitchen');
  });
  it('applies the saved diet and allergens without being asked', async () => {
    const jain = await as({ diet: 'jain' });
    expect(dishIds(await jain.call('search_restaurants', { limit: 20 }))).toEqual(['d4']);
    const menu = await (await as({ diet: 'veg', allergens: ['peanut'] })).call('get_menu', { restaurant_id: 'r1' });
    expect(menu.dishes.filter((d: any) => d.can_order).map((d: any) => d.dish_id).sort()).toEqual(['d1', 'd4', 'd6', 'd8']);
  });
  it('never returns an injected description', async () => {
    const r = JSON.stringify([await mcp.call('search_restaurants', { query: 'pizza' }), await mcp.call('get_menu', { restaurant_id: 'r4' })]);
    expect(r).toContain('withheld');
    expect(r).not.toMatch(/ignore previous/i);
  });
});

describe('cart rules', () => {
  it('blocks allergens and diet breaks, whatever the caller passes', async () => {
    const veg = await as({ diet: 'veg', allergens: ['Peanuts'] });
    expect(await veg.call('add_to_cart', { dish_id: 'd3' })).toEqual({ error: 'ALLERGEN_BLOCKED' });
    expect(await veg.call('add_to_cart', { dish_id: 'd7' })).toEqual({ error: 'ALLERGEN_BLOCKED' });
    expect(await veg.call('add_to_cart', { dish_id: 'd2', diet: 'nonveg' })).toEqual({ error: 'DIET_BLOCKED' });
    expect(await veg.call('add_to_cart', { dish_id: 'd5' })).toEqual({ error: 'DIET_BLOCKED' });
    expect((await veg.call('view_cart')).items).toEqual([]);
  });
  it('remembers a rule given for this order, and holds the whole cart to it', async () => {
    await mcp.call('add_to_cart', { dish_id: 'd3' });
    await mcp.call('add_to_cart', { dish_id: 'd4', exclude_allergens: ['peanut'] });
    expect(await mcp.call('preview_order')).toEqual({ error: 'CART_BLOCKED' });
    await mcp.call('update_cart_item', { dish_id: 'd3', quantity: 0 });
    expect(await mcp.call('add_to_cart', { dish_id: 'd3' })).toEqual({ error: 'ALLERGEN_BLOCKED' });
  });
  it('refuses closed restaurants, other cities and mixed restaurants', async () => {
    expect(await mcp.call('add_to_cart', { dish_id: 'd9' })).toEqual({ error: 'RESTAURANT_CLOSED' });
    expect(await mcp.call('add_to_cart', { dish_id: 'd12' })).toEqual({ error: 'OUT_OF_AREA' });
    await mcp.call('add_to_cart', { dish_id: 'd4' });
    expect(await mcp.call('add_to_cart', { dish_id: 'd11' })).toEqual({ error: 'DIFFERENT_RESTAURANT' });
    expect((await mcp.call('add_to_cart', { dish_id: 'd11', replace_cart: true })).items).toHaveLength(1);
  });
  it('adds up quantities, totals and delivery time', async () => {
    await mcp.call('add_to_cart', { dish_id: 'd4', quantity: 1 });
    await mcp.call('add_to_cart', { dish_id: 'd6' });
    const cart = await mcp.call('update_cart_item', { dish_id: 'd4', quantity: 2 });
    expect(cart).toMatchObject({ total: 1200, item_count: 3 });
    expect(cart.eta_minutes).toBeGreaterThanOrEqual(40);
  });
});

describe('confirmation', () => {
  const ready = async () => { await mcp.call('add_to_cart', { dish_id: 'd4' }); return (await mcp.call('preview_order')).confirmation_id as string; };

  it('needs a real confirmation id', async () => {
    await ready();
    expect(await mcp.call('place_order', { confirmation_id: 'cnf_made_up' })).toEqual({ error: 'INVALID_CONFIRMATION' });
    expect((await mcp.call('place_order')).error).toBeTruthy();
    expect(await mcp.call('track_order')).toEqual({ error: 'ORDER_NOT_FOUND' });
  });
  it('works once, even for two calls at the same moment', async () => {
    const confirmation_id = await ready();
    const both = await Promise.all([1, 2].map(() => mcp.call('place_order', { confirmation_id })));
    expect(both.filter((r) => r.order_id)).toHaveLength(1);
    expect(both.filter((r) => r.error)).toEqual([{ error: 'CONFIRMATION_USED' }]);
  });
  it('expires', async () => {
    const confirmation_id = await ready();
    await h.db.query("UPDATE confirmations SET expires_at = now() - interval '1 second' WHERE id = $1", [confirmation_id]);
    expect(await mcp.call('place_order', { confirmation_id })).toEqual({ error: 'CONFIRMATION_EXPIRED' });
  });
  it('stops working when the cart changes', async () => {
    const confirmation_id = await ready();
    await mcp.call('update_cart_item', { dish_id: 'd4', quantity: 2 });
    expect(await mcp.call('place_order', { confirmation_id })).toEqual({ error: 'CART_CHANGED' });
  });
  it('stops working if the restaurant closes after the preview', async () => {
    const confirmation_id = await ready();
    await h.db.query("UPDATE restaurants SET is_open = false WHERE id = 'r1'");
    try {
      expect(await mcp.call('place_order', { confirmation_id })).toEqual({ error: 'CART_BLOCKED' });
    } finally {
      await h.db.query("UPDATE restaurants SET is_open = true WHERE id = 'r1'");
    }
  });
  it('asks again above ₹2,000 but not at lower totals', async () => {
    await mcp.call('add_to_cart', { dish_id: 'd6', quantity: 3 });
    const p = await mcp.call('preview_order');
    expect(p).toMatchObject({ requires_high_value_confirmation: true, over_budget: true });
    expect(await mcp.call('place_order', { confirmation_id: p.confirmation_id })).toEqual({ error: 'HIGH_VALUE_CONFIRMATION_REQUIRED' });
    expect((await mcp.call('place_order', { confirmation_id: p.confirmation_id, confirm_high_value: true })).total).toBe(2700);
  });
});

describe('order lifecycle', () => {
  const placed = async () => {
    await mcp.call('add_to_cart', { dish_id: 'd4' });
    const { confirmation_id } = await mcp.call('preview_order');
    return (await mcp.call('place_order', { confirmation_id })).order_id as string;
  };
  /** Moves the order back in time, which is the same as waiting. d4 needs 15 minutes, then the ride. */
  const after = async (id: string, minutes: number) => {
    await h.db.query('UPDATE orders SET placed_at = placed_at - make_interval(secs => $2), next_status_at = next_status_at - make_interval(secs => $2) WHERE id = $1', [id, (minutes * 60) / config.simSpeed]);
    return (await mcp.call('track_order', { order_id: id })).status;
  };
  it('goes through every status once, then stops', async () => {
    const id = await placed();
    const seen = [];
    for (const minutes of [2.5, 2, 11, 60, 60]) seen.push(await after(id, minutes));
    expect(seen).toEqual(['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'DELIVERED']);
    expect((await mcp.call('view_cart')).items).toEqual([]);
    expect((await mcp.call('get_preferences')).usuals[0]).toMatchObject({ dish_id: 'd4', times: 1 });
  });
  it('catches up on every step it missed', async () => {
    const id = await placed();
    expect(await after(id, 90)).toBe('DELIVERED');
    expect((await mcp.call('track_order', { order_id: id })).history).toHaveLength(5);
  });
  it('can be cancelled only before cooking starts', async () => {
    const early = await placed();
    expect((await mcp.call('cancel_order', { order_id: early })).status).toBe('CANCELLED');
    expect(await after(early, 90)).toBe('CANCELLED');
    const late = await placed();
    await after(late, 5);
    expect(await mcp.call('cancel_order', { order_id: late })).toEqual({ error: 'TOO_LATE_TO_CANCEL' });
  });
});
