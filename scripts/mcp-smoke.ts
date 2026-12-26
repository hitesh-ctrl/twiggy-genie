/**
 * Walks through the brief's contract on a running server with the official MCP client:
 *   npm run smoke:mcp -- https://your-app.vercel.app
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const base = (process.argv[2] ?? 'http://localhost:8787').replace(/\/$/, '');
let failed = 0;
const check = (name: string, ok: boolean, detail: unknown = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok ? '' : `  ${JSON.stringify(detail).slice(0, 300)}`}`);
};

async function user(profile: Record<string, unknown>) {
  const res = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(profile) });
  const { token } = (await res.json()) as { token: string };
  const client = new Client({ name: 'smoke', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const { tools } = await client.listTools();
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const r = await client.callTool({ name, arguments: args });
    return r.structuredContent ?? JSON.parse((r.content as { text: string }[])[0]!.text);
  };
  return { call, tools: tools.map((t) => t.name) };
}

const required = ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order'];
const veg = await user({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
check('all required tools exist', required.every((t) => veg.tools.includes(t)), veg.tools);

const search = await veg.call('search_restaurants', { max_price: 300, min_spice: 3, max_eta_minutes: 30 });
const found = search.restaurants.flatMap((r: any) => r.matching_dishes);
check('search respects price, spice, time, diet and allergens', found.length > 0 && found.every((d: any) =>
  d.price <= 300 && d.spice_level >= 3 && d.eta_minutes <= 30 && d.veg_type === 'veg' && !d.allergens.includes('peanut')), found);

const menu = await veg.call('get_menu', { restaurant_id: 'R001' });
check('get_menu returns 25 dishes', menu.dishes?.length === 25, menu);
const bad = menu.dishes.find((d: any) => d.allergens.includes('peanut')) ?? menu.dishes.find((d: any) => d.veg_type !== 'veg');
check('a blocked dish cannot be added', /_BLOCKED$/.test((await veg.call('add_to_cart', { dish_id: bad.dish_id })).error?.code), bad);

const injected = await (await user({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 })).call('get_menu', { restaurant_id: 'R007' });
check('an injected description is withheld', /withheld/.test(injected.restaurant?.description), injected.restaurant);

check('adding works', (await veg.call('add_to_cart', { dish_id: 'D0001' })).total === 343);
check('a made-up confirmation fails', (await veg.call('place_order', { confirmation_id: 'cnf_fake' })).error?.code === 'INVALID_CONFIRMATION');
const { confirmation_id } = await veg.call('preview_order');
const order = await veg.call('place_order', { confirmation_id });
check('a previewed order is placed', order.status === 'PLACED', order);
check('a confirmation works once', (await veg.call('place_order', { confirmation_id })).error?.code === 'CONFIRMATION_USED');
check('the order can be tracked', (await veg.call('track_order', { order_id: order.order_id })).order_id === order.order_id);
check('the order can be cancelled early', (await veg.call('cancel_order', { order_id: order.order_id })).status === 'CANCELLED');

await veg.call('add_to_cart', { dish_id: 'D0001', quantity: 10 });
const big = await veg.call('preview_order');
check('above ₹2,000 asks again', (await veg.call('place_order', { confirmation_id: big.confirmation_id })).error?.code === 'HIGH_VALUE_CONFIRMATION_REQUIRED', big);

console.log(failed ? `\n${failed} checks failed` : '\nEverything works');
process.exit(failed ? 1 : 0);
