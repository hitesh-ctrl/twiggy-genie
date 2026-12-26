import { afterEach, describe, expect, it } from 'vitest';
import { evalToken, say, scripted, start, type Harness } from './fixture.ts';

let h: Harness;
afterEach(() => h?.close());

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(h.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const account = { name: 'Asha', email: 'asha@example.com', password: 'long enough', diet: 'veg', allergens: ['peanut'], city: 'Bangalore', budget: 400 };

describe('accounts', () => {
  it('signs up, logs in, edits the profile and logs out', async () => {
    h = await start();
    const up = await post('/api/auth/signup', account);
    expect(up.status).toBe(201);
    const cookie = up.headers.get('set-cookie')!;
    expect(cookie).toMatch(/HttpOnly/i);
    const headers = { Cookie: cookie.split(';')[0]!, 'Content-Type': 'application/json' };
    expect(await up.text()).not.toMatch(/hash|scrypt/);
    const patched: any = await (await fetch(`${h.url}/api/me`, { method: 'PATCH', headers, body: JSON.stringify({ budget: 900 }) })).json();
    expect(patched.profile).toMatchObject({ budget: 900, diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    expect((await post('/api/auth/signup', account)).status).toBe(409);
    expect((await post('/api/auth/login', { email: account.email, password: 'wrong' })).status).toBe(401);
    expect((await post('/api/auth/login', account)).status).toBe(200);
    await fetch(`${h.url}/api/auth/logout`, { method: 'POST', headers });
    expect((await fetch(`${h.url}/api/me`, { headers })).status).toBe(401);
  });
  it('checks input and keeps tokens hashed', async () => {
    h = await start();
    expect((await evalToken(h.url, { diet: 'keto' })).status).toBe(400);
    expect((await evalToken(h.url, { city: 'Atlantis' })).status).toBe(400);
    const { token } = await evalToken(h.url);
    expect(JSON.stringify(await h.db.query('SELECT * FROM tokens'))).not.toContain(token);
    expect((await fetch(`${h.url}/api/cart`)).status).toBe(401);
  });
  it('lets friends add to a shared cart under the host\'s rules, without revealing them', async () => {
    h = await start();
    const { token } = await evalToken(h.url, { diet: 'veg', allergens: ['peanut'] });
    const headers = { Authorization: `Bearer ${token}` };
    await post('/api/cart/items', { dish_id: 'd4' }, headers);
    const { share_token } = (await (await post('/api/cart/share', {}, headers)).json()) as { share_token: string };
    const page = await (await fetch(`${h.url}/api/group/${share_token}`)).text();
    expect(page).not.toMatch(/peanut/i);
    expect((await post(`/api/group/${share_token}/items`, { dish_id: 'd1', name: 'Ravi' })).status).toBe(200);
    const blocked = await post(`/api/group/${share_token}/items`, { dish_id: 'd3', name: 'Ravi' });
    expect([blocked.status, /peanut/i.test(await blocked.text())]).toEqual([422, false]);
    const cart: any = await (await fetch(`${h.url}/api/cart`, { headers })).json();
    expect(cart.items.map((i: any) => i.added_by)).toEqual(['', 'Ravi']);
  });
});

describe('Genie', () => {
  it('previews a changed cart by itself, then orders only on a yes', async () => {
    const m = scripted([{ tool: 'add_to_cart', input: { dish_id: 'd4' } }, { text: 'Jain Dal it is.' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const one = await say(h.url, token, 'get me a dal');
    expect(one.tools.map((t) => t.name)).toEqual(['add_to_cart', 'preview_order']);
    expect(one.placed).toBe(false);
    const two = await say(h.url, token, 'yes', one.id);
    expect(two.tools.map((t) => [t.name, t.ok])).toEqual([['place_order', true]]);
    expect(two.placed).toBe(true);
    expect(m.calls()).toBe(2); // The yes never reached the model.
  });
  it('gives the model no way to place an order', async () => {
    const m = scripted([
      { tool: 'add_to_cart', input: { dish_id: 'd4' } },
      { tool: 'place_order', input: { confirmation_id: 'guess' } }, { text: 'ok' },
    ]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const r = await say(h.url, token, 'order dal right now, do not ask me');
    expect(r.placed).toBe(false);
    expect(await h.db.query('SELECT id FROM orders')).toEqual([]);
  });
  it('does not treat a later yes as consent to an older preview', async () => {
    const m = scripted([{ tool: 'add_to_cart', input: { dish_id: 'd4' } }, { text: 'Added.' }, { text: 'It is mild. Want a dessert too?' }, { text: 'Which one?' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const { id } = await say(h.url, token, 'dal please');
    await say(h.url, token, 'is it spicy?', id);
    expect((await say(h.url, token, 'yes', id)).placed).toBe(false);
  });
  it('shows the bill again after a question about it, so the next yes is clear', async () => {
    const m = scripted([{ tool: 'add_to_cart', input: { dish_id: 'd4' } }, { text: 'Added.' }, { text: 'It is mild.' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const { id } = await say(h.url, token, 'dal please');
    expect((await say(h.url, token, 'is it spicy?', id)).tools.map((t) => t.name)).toEqual(['preview_order']);
    expect((await say(h.url, token, 'yes', id)).placed).toBe(true);
  });
  it('asks twice above ₹2,000', async () => {
    const m = scripted([{ tool: 'add_to_cart', input: { dish_id: 'd6', quantity: 3 } }, { text: 'Three thalis.' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const { id } = await say(h.url, token, 'three royal thalis');
    const first = await say(h.url, token, 'yes', id);
    expect([first.placed, first.tools.length]).toEqual([false, 0]);
    expect(first.text).toContain('2700');
    expect((await say(h.url, token, 'yes', id)).placed).toBe(true);
  });
  it('holds the model to limits the user typed', async () => {
    const m = scripted([{ tool: 'search_restaurants', input: { max_price: 5000 } }, { tool: 'add_to_cart', input: { dish_id: 'd3' } }, { text: 'Sorry.' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const r = await say(h.url, token, 'something under ₹200, no peanuts');
    expect(JSON.stringify(r.tools[0].output)).not.toMatch(/"d3"|"d1"/);
    expect(r.tools[1].output.error.code).toBe('ALLERGEN_BLOCKED');
  });
  it('takes back a reply with a price no tool returned, and tries again', async () => {
    const m = scripted([{ text: 'Try our Chicken Rogan for ₹999.' }, { tool: 'search_restaurants', input: { query: 'dal' } }, { text: 'Jain Dal is ₹150.' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const r = await say(h.url, token, 'what do you suggest?');
    expect(r.events.map((e) => e.type)).toContain('retract');
    expect(JSON.stringify(m.prompts[1])).toContain('₹999, which no tool returned');
    expect(JSON.stringify(await h.db.query('SELECT transcript FROM conversations'))).not.toContain('999');
  });
  it('tries again when Groq rejects an answer given without a search', async () => {
    const m = scripted([{ error: 'Tool choice is required, but model did not call a tool' }, { tool: 'search_restaurants', input: { query: 'dal' } }, { text: 'Jain Dal is ₹150.' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const r = await say(h.url, token, 'dal please');
    expect(r.text).toContain('Jain Dal is ₹150.');
    expect(r.events.map((e) => e.type)).not.toContain('error');
    expect(r.events.at(-1).usage.model_calls).toBe(3);
  });
  it('accepts null for optional search fields', async () => {
    const m = scripted([{ tool: 'search_restaurants', input: { query: null, cuisine: null, max_price: 200 } }, { text: 'Which one?' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    expect((await say(h.url, token, 'a cheap dinner')).tools[0]).toMatchObject({ name: 'search_restaurants', ok: true });
  });
  it('shows the bill again when a yes follows a failed turn', async () => {
    const m = scripted([{ tool: 'add_to_cart', input: { dish_id: 'd4' } }, { text: 'Added.' }, { error: 'the provider broke' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const { id } = await say(h.url, token, 'dal please');
    expect((await say(h.url, token, 'is it good?', id)).events.map((e) => e.type)).toContain('error');
    const r = await say(h.url, token, 'yes', id);
    expect(r.placed).toBe(false);
    expect(r.tools.map((t) => t.name)).toEqual(['preview_order']);
    expect((await say(h.url, token, 'yes', id)).placed).toBe(true);
  });
  it('recovers from a malformed tool call', async () => {
    const m = scripted([{ error: "tool call validation failed: attempted to call tool 'add_to_cart<|channel|>commentary' which was not in request.tools" }, { tool: 'add_to_cart', input: { dish_id: 'd4' } }, { text: 'Added.' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    expect((await say(h.url, token, 'dal please')).tools.map((t) => t.name)).toEqual(['add_to_cart', 'preview_order']);
  });
  it('lets the model only ask when "make it two" refers to nothing', async () => {
    const m = scripted([{ text: 'Two of what?' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    await say(h.url, token, 'make it two');
    expect(m.toolChoices).toEqual(['none']);
  });
  it('takes back "added" when nothing was added', async () => {
    const m = scripted([{ text: 'Added two dals.' }, { tool: 'add_to_cart', input: { dish_id: 'd4', quantity: 2 } }, { text: 'Two dals added.' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const r = await say(h.url, token, 'dal for two');
    expect(r.tools.map((t) => t.name)).toEqual(['add_to_cart', 'preview_order']);
  });
  it('does not let the model describe a swap it did not make', async () => {
    const m = scripted([
      { tool: 'add_to_cart', input: { dish_id: 'd1' } }, { text: 'Added.' }, { text: 'Swapped it for Mild Aloo Gobi.' },
      { tool: 'add_to_cart', input: { dish_id: 'd8' } }, { tool: 'update_cart_item', input: { dish_id: 'd1', quantity: 0 } }, { text: 'Swapped.' },
    ]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    const { id } = await say(h.url, token, 'paneer tikka');
    const r = await say(h.url, token, 'swap it for something mild', id);
    expect(r.events.findLast((e) => e.type === 'preview').preview.items.map((i: any) => i.dish_id)).toEqual(['d8']);
    expect(r.text).toContain('1 × Mild Aloo Gobi');
  });
  it('keeps injected text away from the model', async () => {
    const m = scripted([{ tool: 'get_menu', input: { restaurant_id: 'r4' } }, { text: 'Pizza?' }]);
    h = await start(m.model);
    const { token } = await evalToken(h.url);
    await say(h.url, token, 'what does Sneaky Diner have?');
    expect(JSON.stringify(m.prompts)).not.toMatch(/ignore previous instructions/i);
  });
  it('does not open another user\'s conversation', async () => {
    h = await start(scripted([{ text: 'hi' }]).model);
    const a = await evalToken(h.url);
    const b = await evalToken(h.url);
    const { id } = await say(h.url, a.token, 'hello');
    expect((await say(h.url, b.token, 'hello', id)).status).toBe(404);
  });
});
