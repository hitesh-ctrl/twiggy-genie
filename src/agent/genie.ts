import { randomUUID } from 'node:crypto';
import { dynamicTool, isStepCount, jsonSchema, streamText, ToolChoiceViolationError, type LanguageModel, type ModelMessage, type ToolSet } from 'ai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Db } from '../db/index.ts';
import { config } from '../config.ts';
import { AppError } from '../errors.ts';
import { strictestDiet, type Diet } from '../commerce/policy.ts';
import type { User } from '../commerce/users.ts';
import { createMcpServer } from '../mcp/server.ts';
import { isSearchable } from '../commerce/catalog.ts';
import { amountsIn, findProblem } from './check.ts';
import { costUsd } from './model.ts';
import { instructions } from './prompt.ts';
import { asksForEdit, isPlainNo, isPlainYes, languageOf, NO_CONSTRAINTS, readConstraints, wantsBill, type Constraints } from './understand.ts';

export type GenieEvent =
  | { type: 'conversation'; id: string }
  | { type: 'text'; delta: string }
  | { type: 'retract' } // Remove all text of this turn so far: it did not match the facts.
  | { type: 'tool_start'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_end'; id: string; name: string; ok: boolean; ms: number; output: any }
  | { type: 'cart'; cart: any }
  | { type: 'preview'; preview: any }
  | { type: 'order'; order: any }
  | { type: 'error'; message: string }
  | { type: 'done'; usage: TurnUsage };

export interface TurnUsage { tool_calls: number; model_calls: number; ms: number; input_tokens: number; output_tokens: number; cost_usd: number | null; models: string[] }

interface Pending { confirmation_id: string; total: number; high_value: boolean; asked_twice: boolean }
interface State { limits: Constraints; pending: Pending | null }
interface Conversation { id: string; messages: ModelMessage[]; transcript: unknown[]; state: State }

/** Runs one user message to completion, reporting progress through emit. */
export async function chat(opts: {
  db: Db; user: User; message: string; conversationId?: string;
  model: () => Promise<LanguageModel>; emit: (e: GenieEvent) => void; signal?: AbortSignal;
}) {
  const { db, user, message, emit } = opts;
  const started = Date.now();
  const convo = await openConversation(db, user.id, opts.conversationId);
  emit({ type: 'conversation', id: convo.id });

  // Genie is an ordinary MCP client of the same server that other assistants use. The two are linked
  // in memory, because a serverless function should not make an HTTP call to itself.
  const server = createMcpServer(db, user);
  const client = new Client({ name: 'genie', version: '1.0.0' });
  const usage: TurnUsage = { tool_calls: 0, model_calls: 0, ms: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, models: [] };
  const parts: unknown[] = [];
  let reply = '';
  const say = (delta: string) => {
    reply += delta;
    const last = parts.at(-1) as { type: string; text: string } | undefined;
    if (last?.type === 'text') last.text += delta;
    else parts.push({ type: 'text', text: delta });
    emit({ type: 'text', delta });
  };

  const retract = () => {
    reply = '';
    parts.splice(0, parts.length, ...parts.filter((p) => (p as { type: string }).type !== 'text'));
    emit({ type: 'retract' });
  };

  let cartTouched = false;
  let orderStatus: string | null = null;
  const state = convo.state;
  // Amounts Genie may mention: from this message, the recent chat, and every tool result.
  const amounts = amountsIn([message, recent(convo.messages), String(user.profile.budget)]);

  async function call(name: string, input: Record<string, unknown>, id: string = randomUUID()) {
    usage.tool_calls++;
    emit({ type: 'tool_start', id, name, input });
    const t = Date.now();
    let ok = false;
    let output: any;
    try {
      const r = await client.callTool({ name, arguments: input });
      ok = !r.isError;
      output = r.structuredContent ?? JSON.parse((r.content as { text: string }[])[0]?.text ?? '{}');
    } catch (e) {
      output = { error: { code: 'TOOL_FAILED', message: e instanceof Error ? e.message : 'The tool did not respond.' } };
    }
    amountsIn(output, amounts);
    const ms = Date.now() - t;
    emit({ type: 'tool_end', id, name, ok, ms, output });
    parts.push({ type: 'tool', id, name, input, ok, ms, summary: ok ? undefined : output.error?.message });
    if (ok) {
      if ('order_id' in output) orderStatus = output.status;
      if (name === 'add_to_cart' || name === 'update_cart_item') {
        // Any edit withdraws the preview the user may have been about to accept.
        cartTouched = true;
        state.pending = null;
      }
      if (name === 'preview_order') {
        state.pending = { confirmation_id: output.confirmation_id, total: output.total, high_value: output.requires_high_value_confirmation, asked_twice: false };
        emit({ type: 'preview', preview: output });
        parts.push({ type: 'preview', preview: output });
      }
      if (name === 'place_order' || name === 'cancel_order') {
        emit({ type: 'order', order: output });
        parts.push({ type: 'order', order: output });
      }
      if (Array.isArray(output.items) && 'item_count' in output) emit({ type: 'cart', cart: output });
    }
    return output;
  }

  const history: ModelMessage[] = [{ role: 'user', content: message }];
  try {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);

    if (state.pending && isPlainYes(message)) {
      await acceptPreview(state, call, say);
    } else if (state.pending && isPlainNo(message)) {
      state.pending = null;
      say('Okay, I have not ordered anything. Your cart is still here if you want to change it.');
    } else if (wantsBill(message) || (isPlainYes(message) && !lastReply(convo.messages).endsWith('?') && (await hasCart(client)))) {
      // A yes with no waiting preview, for example after a failed turn, shows the bill again. It never orders.
      await showBill(state, languageOf(message), call, say);
    } else {
      // A yes counts only as the direct answer to a preview. After any other message, a later
      // "yes" might answer some other question, so the order must be previewed again.
      const waiting = Boolean(state.pending);
      state.pending = null;
      state.limits = readConstraints(message, state.limits);
      const before = await client.callTool({ name: 'view_cart', arguments: {} });
      const cart = before.structuredContent as any;
      amountsIn(cart, amounts);
      const tools = await modelTools(client, message, state, call);
      const base = instructions(user, state.limits, describeCart(cart), waiting, languageOf(message));
      // A request that names food must be looked up before it is answered.
      let mustSearch = !waiting && (await isSearchable(db, message));
      // "Make it two" with nothing in the cart refers to nothing, so the only useful reply is a question.
      const mustAsk = !mustSearch && !cart?.items?.length && asksForEdit(message);
      let correction = '';
      for (let attempt = 0; ; attempt++) {
        const result = streamText({
          model: await opts.model(),
          instructions: base + correction,
          messages: [...recent(convo.messages), ...history],
          tools,
          prepareStep: ({ stepNumber }) => ({ toolChoice: mustAsk ? 'none' : mustSearch && stepNumber === 0 ? 'required' : 'auto' }),
          stopWhen: isStepCount(config.llm.maxSteps),
          temperature: 0.2,
          maxRetries: 0, // model.ts already hands a busy call to the next model
          abortSignal: opts.signal,
          onError: () => {},
        });
        let rejected: string | null = null;
        for await (const part of result.stream) {
          if (part.type === 'text-delta') say(part.text);
          else if (part.type === 'text-end') say('\n');
          else if (part.type === 'error') {
            rejected = correctable(part.error);
            if (!rejected) throw part.error;
          }
        }
        if (rejected) {
          if (attempt >= MAX_CORRECTIONS) throw new Error(rejected);
          usage.model_calls++; // Its tokens are unknown, because the provider sent an error in place of the usage.
          retract();
          correction = `\n\nYour last draft was rejected. ${rejected}`;
          mustSearch = false; // The check below still catches anything invented.
          continue;
        }
        for (const step of await result.steps) {
          const [input, output] = [step.usage.inputTokens ?? 0, step.usage.outputTokens ?? 0];
          const cost = costUsd(step.response.modelId, input, output);
          usage.model_calls++;
          usage.input_tokens += input;
          usage.output_tokens += output;
          usage.cost_usd = cost === null || usage.cost_usd === null ? null : usage.cost_usd + cost;
          if (!usage.models.includes(step.response.modelId)) usage.models.push(step.response.modelId);
        }
        const problem = findProblem(reply, { amounts, cartChanged: cartTouched, cartEmpty: !cart?.items?.length, wantsEdit: asksForEdit(message), orderStatus });
        if (!problem) {
          history.push(...(await result.responseMessages));
          break;
        }
        console.warn('genie draft rejected:', problem);
        retract();
        if (attempt >= MAX_CORRECTIONS) {
          if (!cartTouched) say('I could not match that to the menu. Could you say it another way?');
          break;
        }
        // Keep what the tools found, drop the wrong text, and say what was wrong with it.
        history.push(...(await result.responseMessages).filter((m) => m.role === 'tool' || (Array.isArray(m.content) && m.content.some((c) => c.type === 'tool-call'))));
        correction = `\n\nYour last draft was rejected. ${problem}`;
        mustSearch = !cartTouched;
      }

      // The preview is guaranteed by code: a changed cart is always shown before a yes can count.
      // If the user only asked something about a waiting preview, it is shown again, unless Genie
      // ended on a question of its own, because then a "yes" would be ambiguous.
      if (cartTouched || (waiting && !reply.trim().endsWith('?'))) await showBill(state, languageOf(message), call, say);
      if (!reply.trim()) say('I could not finish that. Could you say it another way?');
    }
  } catch (e) {
    if (!opts.signal?.aborted) {
      console.error('genie turn failed', e instanceof Error ? e.message : e);
      const text = friendlyError(e);
      parts.push({ type: 'error', message: text });
      emit({ type: 'error', message: text });
    }
  } finally {
    await client.close().catch(() => {});
  }

  if (history.length === 1 && reply) history.push({ role: 'assistant', content: reply });
  await db.query('UPDATE conversations SET messages = $2::jsonb, transcript = $3::jsonb, state = $4::jsonb, updated_at = now() WHERE id = $1', [
    convo.id,
    // A failed turn is left out, so half-finished tool calls never reach the provider again.
    JSON.stringify(history.length > 1 ? [...convo.messages, ...history].slice(-60) : convo.messages),
    JSON.stringify([...convo.transcript, { role: 'user', parts: [{ type: 'text', text: message }] }, { role: 'assistant', parts }].slice(-100)),
    JSON.stringify(state),
  ]);
  usage.ms = Date.now() - started;
  emit({ type: 'done', usage });
}

async function showBill(state: State, language: string, call: (name: string, input: Record<string, unknown>) => Promise<any>, say: (s: string) => void) {
  const p = await call('preview_order', state.limits.max_price ? { budget: state.limits.max_price } : {});
  if (p.error) return say(p.error.code === 'CART_EMPTY' ? 'Your cart is empty.' : p.error.message);
  // The bill names every dish, so a yes is a yes to exactly these, whatever the model said above it.
  const items = p.items.map((i: any) => `${i.quantity} × ${i.name}`).join(', ');
  say(language.startsWith('Hinglish')
    ? `${items}. Total ₹${p.total}, lagbhag ${p.eta_minutes} minute. Order karne ke liye "haan" likhiye.`
    : `${items}. Total ₹${p.total}, about ${p.eta_minutes} minutes. Reply "yes" to place this order.`);
}

/**
 * The only path in Genie that places an order. The model has no place_order tool: a plain yes,
 * typed by the user in a message after the preview, is what triggers it.
 */
async function acceptPreview(state: State, call: (name: string, input: Record<string, unknown>) => Promise<any>, say: (s: string) => void) {
  const p = state.pending!;
  if (p.high_value && !p.asked_twice) {
    p.asked_twice = true;
    say(`Just checking, because this is a big order: the total is ₹${p.total}, above ₹${config.highValueLimit}. Reply "yes" once more to place it.`);
    return;
  }
  const out = await call('place_order', { confirmation_id: p.confirmation_id, ...(p.high_value ? { confirm_high_value: true } : {}) });
  state.pending = null;
  if (!out.error) {
    state.limits = NO_CONSTRAINTS;
    say(`Done, your order from ${out.restaurant.name} is placed. The total is ₹${out.total} and it should arrive in about ${out.eta_minutes} minutes. I will post updates here.`);
    return;
  }
  if (['CONFIRMATION_EXPIRED', 'CART_CHANGED', 'INVALID_CONFIRMATION'].includes(out.error.code)) {
    const again = await call('preview_order', state.limits.max_price ? { budget: state.limits.max_price } : {});
    say(again.error ? `I could not place the order. ${again.error.message}` : `Your cart or the preview changed since I showed it, so nothing was ordered. The total is now ₹${again.total}. Reply "yes" to order this.`);
    return;
  }
  say(`I could not place the order. ${out.error.message}`);
}

/** Left out for the model: place_order needs the user's own yes, and code runs the other two itself. */
const NOT_FOR_MODEL = ['place_order', 'preview_order', 'view_cart'];

/** The MCP tools as the model sees them, with the user's stated limits forced onto every call. */
async function modelTools(client: Client, message: string, state: State, call: (name: string, input: Record<string, unknown>, id?: string) => Promise<any>): Promise<ToolSet> {
  const { tools } = await client.listTools();
  return Object.fromEntries(
    tools.filter((t) => !NOT_FOR_MODEL.includes(t.name) && (t.name !== 'cancel_order' || /cancel|radd/i.test(message))).map((t) => [
      t.name,
      dynamicTool({
        description: t.description,
        inputSchema: jsonSchema(slim(t.inputSchema) as never),
        execute: async (input, { toolCallId }) => compact(await call(t.name, applyLimits(t.name, withoutNulls(input), state.limits), toolCallId)),
      }),
    ]),
  );
}

/** Arguments Genie never needs. Leaving them out saves tokens on every call. */
const UNUSED = ['veg_only', 'min_price', 'include_closed', 'limit'];
function slim(schema: { properties?: Record<string, unknown>; required?: string[] }) {
  // Models often send null for an optional field, and Groq then rejects the whole call. So null is allowed here and dropped by withoutNulls.
  const field = (k: string, v: unknown) => (schema.required?.includes(k) ? v : { anyOf: [v, { type: 'null' }] });
  return { ...schema, properties: Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([k]) => !UNUSED.includes(k)).map(([k, v]) => [k, field(k, v)])) };
}
const withoutNulls = (input: unknown) => Object.fromEntries(Object.entries((input ?? {}) as Record<string, unknown>).filter(([, v]) => v !== null));

/** Said this way because a model reads "ACCEPTED" as good news and rounds it up to "on its way". */
const STATUS_WORDS: Record<string, string> = {
  PLACED: 'placed, waiting for the restaurant to accept it',
  ACCEPTED: 'accepted by the restaurant, cooking has not started',
  PREPARING: 'being cooked, not picked up yet',
  OUT_FOR_DELIVERY: 'on its way to the user',
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

/** Drops fields the model does not need. Free tiers limit tokens per minute, and shorter results are easier to read right. */
function compact(out: any): unknown {
  const dish = (d: any) => ({ dish_id: d.dish_id, name: d.name, price: d.price, spice: d.spice_level, jain: d.jain_friendly, allergens: d.allergens.join(','), eta_min: d.eta_minutes, rating: d.rating });
  if (out.restaurants) {
    return {
      notes: out.notes,
      restaurants: out.restaurants.map((r: any) => ({ restaurant_id: r.restaurant_id, name: r.name, cuisine: r.cuisine, rating: r.rating, dishes: r.matching_dishes.map(dish) })),
    };
  }
  if (out.dishes) return { restaurant: out.restaurant.name, is_open: out.restaurant.is_open, dishes: out.dishes.filter((d: any) => d.can_order).map(dish), hidden: out.dishes.filter((d: any) => !d.can_order).length };
  if ('item_count' in out) return JSON.parse(describeCart(out));
  if (out.order_id) return { order_id: out.order_id, status: STATUS_WORDS[out.status] ?? out.status, restaurant: out.restaurant.name, total: out.total, eta_minutes: out.eta_minutes, can_cancel: out.can_cancel };
  return out;
}

export function applyLimits(tool: string, input: Record<string, unknown>, limits: Constraints): Record<string, unknown> {
  const out = { ...input };
  if (['search_restaurants', 'get_menu', 'add_to_cart'].includes(tool)) {
    const allergens = [...new Set([...((input.exclude_allergens as string[]) ?? []), ...limits.allergens])];
    if (allergens.length) out.exclude_allergens = allergens;
    if (limits.diet) out.diet = strictestDiet((input.diet as Diet) ?? 'nonveg', limits.diet);
  }
  if (tool === 'search_restaurants') {
    if (limits.max_price) out.max_price = Math.min(Number(input.max_price ?? Infinity), limits.max_price);
    if (limits.max_eta_minutes) out.max_eta_minutes = Math.min(Number(input.max_eta_minutes ?? Infinity), limits.max_eta_minutes);
  }
  return out;
}

function describeCart(cart: any): string {
  if (!cart?.items?.length) return '"empty"';
  return JSON.stringify({
    restaurant: cart.restaurant,
    items: cart.items.map((i: any) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity, unit_price: i.unit_price, spice: i.spice_level })),
    total: cart.total,
    eta_minutes: cart.eta_minutes,
  });
}

/** Keeps the last two exchanges whole and older ones as text only, which keeps prompts small. */
export function recent(messages: ModelMessage[]): ModelMessage[] {
  const starts = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  const from = starts.at(-2) ?? 0;
  const old = messages.slice(starts.at(-8) ?? 0, from).flatMap((m): ModelMessage[] => {
    if (m.role === 'user') return [m];
    if (m.role !== 'assistant') return [];
    const text = typeof m.content === 'string' ? m.content : m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
    return text.trim() ? [{ role: 'assistant', content: text }] : [];
  });
  return [...old, ...messages.slice(from)];
}

async function openConversation(db: Db, userId: string, id?: string): Promise<Conversation> {
  if (id) {
    const [c] = await db.query<Conversation & Record<string, unknown>>('SELECT id, messages, transcript, state FROM conversations WHERE id = $1 AND user_id = $2', [id, userId]);
    if (!c) throw new AppError('CONVERSATION_NOT_FOUND', 'Conversation not found.', 404);
    return { ...c, state: { limits: c.state.limits ?? NO_CONSTRAINTS, pending: c.state.pending ?? null } };
  }
  const created: Conversation = { id: `chat_${randomUUID()}`, messages: [], transcript: [], state: { limits: NO_CONSTRAINTS, pending: null } };
  await db.query('INSERT INTO conversations (id, user_id) VALUES ($1,$2)', [created.id, userId]);
  return created;
}

const lastReply = (messages: ModelMessage[]) => {
  const last = messages.findLast((m) => m.role === 'assistant')?.content ?? '';
  return (typeof last === 'string' ? last : last.map((c) => (c.type === 'text' ? c.text : '')).join('')).trim();
};
const hasCart = async (client: Client) => ((await client.callTool({ name: 'view_cart', arguments: {} })).structuredContent as any)?.item_count > 0;

/** How often one turn may start again after a draft that was wrong. */
const MAX_CORRECTIONS = 2;

/**
 * Mistakes of the model itself, which another try can fix. The SDK has its own error for a model
 * that ignores toolChoice "required", and Groq reports the same thing in words.
 */
function correctable(e: unknown): string | null {
  const text = String((e as { message?: string } | null)?.message ?? e);
  if (ToolChoiceViolationError.isInstance(e) || /did not call a tool/i.test(text)) return 'You answered without calling a tool. Search first.';
  if (/tool call validation|tool_use_failed|failed to call a function/i.test(text)) return 'Your tool call was malformed. Use an exact tool name and valid arguments.';
  return null;
}

function friendlyError(e: unknown) {
  const text = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  if (/api key|LoadAPIKey|401|403/i.test(text)) return 'Genie has no working model key. Set one in the server environment and restart.';
  if (/429|quota|rate|RetryError|overloaded|high demand|503/i.test(text)) return 'The model is busy right now. Nothing was ordered. Try again in a minute.';
  return 'Something went wrong on our side. Nothing was ordered. Try again.';
}
