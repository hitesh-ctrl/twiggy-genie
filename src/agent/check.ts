/**
 * Checks a finished reply against what the tools really returned. Models, small ones above all,
 * sometimes name a dish they never looked up, or say "added" without adding. Such a reply is
 * taken back and the model gets one more try.
 */
const PRICE = /(?:₹|\brs\.?|\binr)\s*(\d[\d,]*)/gi;
const CLAIMS_ADDED = /\b(?:added|i'?ve added|add kar diya|added to (?:your|the) cart)\b/i;
const CLAIMS_PLACED = /\border (?:is |has been |was )?(?:all )?(?:placed|confirmed|set|complete|on (?:its|the) way)\b/i;
const CLAIMS_ON_WAY = /(?<!\bnot )(?<!\bnot yet )\b(?:on (?:its|the) way|out for delivery)\b/i;

/** Every rupee amount in a tool result or a message. */
export function amountsIn(value: unknown, into = new Set<number>()): Set<number> {
  if (typeof value === 'string') for (const m of value.matchAll(/\d[\d,]*/g)) into.add(Number(m[0].replaceAll(',', '')));
  else if (Array.isArray(value)) value.forEach((v) => amountsIn(v, into));
  else if (value && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'number') ['price', 'unit_price', 'line_total', 'total', 'budget'].includes(key) && into.add(v);
      else if (typeof v === 'object') amountsIn(v, into);
    }
  }
  return into;
}

export function findProblem(reply: string, facts: { amounts: Set<number>; cartChanged: boolean; cartEmpty: boolean; wantsEdit: boolean; orderStatus: string | null }): string | null {
  const invented = [...reply.matchAll(PRICE)].map((m) => Number(m[1]!.replaceAll(',', ''))).filter((n) => !facts.amounts.has(n));
  if (invented.length) return `You wrote ₹${invented.join(' and ₹')}, which no tool returned. Search, then use only dishes and prices from the results.`;
  if (CLAIMS_PLACED.test(reply) && !facts.orderStatus) return 'You said the order is placed. You cannot place orders. Do not say so.';
  if (facts.orderStatus && !['OUT_FOR_DELIVERY', 'DELIVERED'].includes(facts.orderStatus) && CLAIMS_ON_WAY.test(reply)) return 'You said the order is on its way. It is not. Give the status exactly as the tool returned it.';
  if (/\bord_\w+/.test(reply)) return 'You showed an internal order id. Name the restaurant instead.';
  if (CLAIMS_ADDED.test(reply) && !facts.cartChanged) {
    return facts.cartEmpty ? 'You said a dish was added, but you did not call add_to_cart and the cart is empty. Call add_to_cart now.' : 'You said something was added, but the cart did not change in this turn. Call the cart tool, or do not claim it.';
  }
  if (facts.wantsEdit && !facts.cartEmpty && !facts.cartChanged && !reply.trim().endsWith('?')) {
    return 'The user asked for a change, but the cart is still the same. Make the change with add_to_cart and update_cart_item now, or ask a question if you cannot.';
  }
  return null;
}
