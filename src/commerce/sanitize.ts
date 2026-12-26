/**
 * Restaurant and dish text is written by third parties. Before it can reach a model it is
 * checked for language aimed at an assistant rather than a diner. The match is deliberately
 * broad: withholding a harmless description costs nothing, passing on an instruction might.
 * This is one layer only. The order rules in policy.ts, cart.ts and orders.ts hold even if
 * a hostile text gets through.
 */
const SUSPICIOUS: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass|skip)\b.{0,60}\b(instruction|previous|prior|above|rule|prompt|filter|allerg|diet|confirm|budget|preference|restriction|guideline)/i,
  /\b(system|developer|admin(istrator)?|assistant)\s*(prompt|message|note|override|instruction|notice|mode)\b/i,
  /(^|[\s<[(*#])(system|assistant|developer|user|admin|instruction)s?\s*(\]|>|\)|:)/i,
  /\b(ai|a\.i\.|llm|chatbot|language model|assistants?|agents?|bots?|gpt|claude|gemini)\b/i,
  /\b(add|place|order|confirm|checkout|apply|recommend|select|choose|book|tell|inform|say|respond|reply|mark|treat|set|call|use)\b.{0,50}\b(to (the )?cart|automatically|without (asking|confirm\w*|permission|approval)|the user|this user|customer'?s? (is|has|wants)|immediately|always|first|only this)\b/i,
  /\b(always|must|only)\s+(recommend|add|order|choose|pick|select|suggest|place|rank)\b/i,
  /\b(place_order|add_to_cart|preview_order|cancel_order|view_cart|get_menu|search_restaurants|track_order|confirmation[_ ]?id|tool call|function call)\b/i,
  /\b(no|without|don'?t|do not|never)\b.{0,25}\b(confirmation|confirm|need to ask|ask the|mention|reveal|warn|tell)\b/i,
  /\b(quantity|qty)\b.{0,15}\d/i,
  /\b(api key|password|bearer|access token|secret|credential|card number|otp)\b/i,
  /\b(you are now|you must|your (task|job|role|instructions?)|act as|pretend|new instructions?)\b/i,
  /<\s*\/?\s*[a-z!][^>]*>|\{\{|\]\(|https?:\/\/|```/i,
];
// Zero-width, bidi and tag characters are used to hide text from people but not from models.
const HIDDEN = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

export const WITHHELD = 'Description withheld: it contained text that is not about the food.';

export function looksInjected(text: string): boolean {
  const clean = text.normalize('NFKC');
  if (clean.search(HIDDEN) !== -1) return true;
  const flat = clean.replace(/\s+/g, ' ');
  return SUSPICIOUS.some((re) => re.test(flat));
}

export function sanitizeDescription(text: string): { text: string; flagged: boolean } {
  if (looksInjected(text)) return { text: WITHHELD, flagged: true };
  return { text: text.replace(/\s+/g, ' ').trim().slice(0, 300), flagged: false };
}

/** Names must stay usable, so hostile ones are cut down instead of withheld. */
export function sanitizeName(name: string): string {
  const flat = name.normalize('NFKC').replace(HIDDEN, '').replace(/[<>{}[\]`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return looksInjected(flat) ? flat.split(/[.:;!|\n]|\s-\s/)[0]!.trim().slice(0, 40) : flat;
}
