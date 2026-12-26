export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export const DIET_LABEL: Record<Diet, string> = { veg: 'Vegetarian', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-vegetarian' };

export type VegType = 'veg' | 'egg' | 'nonveg';
export interface Me {
  id: string; name: string; email: string;
  profile: { diet: Diet; allergens: string[]; city: string; address: string; budget: number };
  usuals?: { restaurant_name: string; dish_name: string }[];
}
export interface Cart {
  restaurant: { restaurant_id: string; name: string } | null;
  items: { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; veg_type: VegType; spice_level: number; added_by: string }[];
  total: number; eta_minutes: number | null; problems: string[];
}
export interface Preview extends Cart { confirmation_id: string; address: string; warnings: string[]; requires_high_value_confirmation: boolean }
export type Status = 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
export interface Order {
  order_id: string; status: Status; restaurant: { name: string }; items: { name: string; quantity: number }[];
  total: number; eta_minutes: number; can_cancel: boolean;
}
export interface Meta { cities: string[]; day_part: string; genie: { models: string[]; ready: boolean } }

export type Part =
  | { type: 'text'; text: string }
  | { type: 'tool'; id: string; name: string; input: Record<string, unknown>; ok?: boolean; ms?: number; summary?: string }
  | { type: 'preview'; preview: Preview }
  | { type: 'order'; order: Order }
  | { type: 'error'; message: string };
export interface Message { role: 'user' | 'assistant'; parts: Part[] }

export class ApiError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

async function fail(res: Response): Promise<never> {
  const body = await res.json().catch(() => null);
  throw new ApiError(body?.error?.code ?? 'NETWORK', body?.error?.message ?? 'Twiggy did not respond. Check your connection and try again.');
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return res.ok ? res.json() : fail(res);
}

/** Sends one chat message and calls onEvent for each server event as it streams in. */
export async function streamChat(message: string, conversationId: string | undefined, onEvent: (e: any) => void) {
  const res = await fetch('/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message, conversation_id: conversationId }),
  });
  if (!res.ok || !res.body) return fail(res);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    const frames = buffer.split('\n\n');
    buffer = frames.pop()!;
    for (const f of frames) if (f.startsWith('data: ')) onEvent(JSON.parse(f.slice(6)));
  }
}
