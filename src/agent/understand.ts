import { allergensInText, canonicalAllergens, strictestDiet, type Diet } from '../commerce/policy.ts';

/**
 * Hard limits the user states in plain words. They are read in code, so they are applied to
 * every tool call even if the model forgets them.
 */
export interface Constraints {
  allergens: string[];
  diet: Diet | null;
  max_price: number | null;
  max_eta_minutes: number | null;
}
export const NO_CONSTRAINTS: Constraints = { allergens: [], diet: null, max_price: null, max_eta_minutes: null };

const NUMBER_WORDS: Record<string, string> = { 'half an hour': '30 minutes', 'half hour': '30 minutes', 'aadhe ghante': '30 minutes', 'an hour': '60 minutes', 'one hour': '60 minutes', 'ek ghante': '60 minutes' };

export function readConstraints(message: string, before: Constraints = NO_CONSTRAINTS): Constraints {
  let t = ` ${message.toLowerCase().replace(/[’]/g, "'").replace(/(\d),(\d{3})/g, '$1$2')} `;
  for (const [k, v] of Object.entries(NUMBER_WORDS)) t = t.replaceAll(k, v);
  const out: Constraints = { ...before, allergens: [...before.allergens] };

  const avoid: string[] = [];
  const add = (s: string | undefined) => s && avoid.push(...allergensInText(s));
  // "No cheese" is a taste, not a dairy allergy, so ingredient words count only next to "allergic".
  const taste = (s: string) => s.replace(/\b(?:peanut butter)\b/g, 'peanut').replace(/\b(?:paneer|cheese|butter|ghee|curd|dahi|cream|maida|atta|tofu)\b/g, '');
  for (const m of t.matchAll(/\b(no|without|avoid|avoiding|minus|bina|skip|not any|allergic to|allergy to|intolerant to|can'?t (?:have|eat)|don'?t (?:eat|want|add)|free of|free from)\s+([^.;!?\n]{1,60})/g)) {
    // Stop at words that begin a new thought: "no peanuts but extra butter".
    const part = m[2]!.split(/\b(?:but|under|below|within|in \d|for|please|i'?m|i am|with|that|which|extra|only|deliver\w*|arriv\w*)\b/)[0]!;
    add(/^(allerg|intol)/.test(m[1]!) ? part : taste(part));
  }
  for (const m of t.matchAll(/([a-z]+(?: [a-z]+)?)[\s-]+(?:allergy|allergies|intoleran\w+|allergic|free\b(?! delivery)|nahi|mat|se allergy)/g)) add(m[1]);
  out.allergens = canonicalAllergens([...out.allergens, ...avoid]);

  const negated = /\b(?:not|non|isn'?t|aren'?t)[\s-]+(?:a )?(?:pure )?(?:veg|vegetarian|jain)\b/.test(t);
  if (!negated) {
    const says = (word: string) => new RegExp(
      `\\b(?:i'?m|i am|we'?re|we are|am|strictly|strict|pure|shudh|only|main|mai|hum)\\s+(?:a |an |strictly |strict |pure )*(?:${word})\\b|\\b(?:${word})\\s+(?:only|hoon|hu|hun|hain|person)\\b`).test(t);
    if (says('jain') || /\bno onion\b.{0,8}\bgarlic\b/.test(t)) out.diet = strictestDiet(out.diet ?? 'nonveg', 'jain');
    else if (says('veg|vegetarian|veggie|shakahari')) out.diet = strictestDiet(out.diet ?? 'nonveg', 'veg');
    else if (says('eggetarian')) out.diet = strictestDiet(out.diet ?? 'nonveg', 'eggetarian');
  }

  const money = '(?:₹|rs\\.?|inr|rupees)?\\s*(\\d{2,6})(?!\\s*(?:-|–)?\\s*(?:min|km|kcal|cal|%|hour|people|log))';
  const price =
    t.match(new RegExp(`(?:under|below|less than|lower than|at most|max(?:imum)?|within|up ?to|cheaper than|not more than|<|budget(?: of| is| hai|:)?)\\s*${money}\\b`)) ??
    t.match(/(?:₹|rs\.?)?\s*(\d{2,6})\s*(?:₹|rs\.?|rupees|rupaye|bucks)?\s*(?:ke andar|se kam|tak\b|max\b|or less|budget)/);
  if (price) out.max_price = Number(price[1]);
  else if (/\b(?:any (?:price|budget)|price (?:doesn'?t|does not) matter|no budget|budget (?:doesn'?t|does not) matter|(?:forget|ignore) (?:the )?(?:price|budget))\b/.test(t)) out.max_price = null;

  const eta = t.match(/(?:in|within|under|less than|by|max|next|<)\s*(\d{1,3})\s*-?\s*(?:min|minute|minutes|mins)\b/) ?? t.match(/(\d{1,3})\s*(?:min|minute|minutes|mins)\s*(?:me|mein|ke andar|or less|max|delivery)\b/);
  if (eta) out.max_eta_minutes = Number(eta[1]);
  else if (/\b(?:any time|no (?:rush|hurry)|time (?:doesn'?t|does not) matter)\b/.test(t)) out.max_eta_minutes = null;
  return out;
}

const YES = new Set('yes y yeah yep yup ya haan han haa ha ji ok okay okey sure confirm confirmed correct proceed absolutely definitely done theek thik sahi chalo'.split(' '));
const FILLER = new Set('please pls go ahead do it place the order now it that this my order looks good perfect great is to me i thats fine hai kar karo kardo do de dijiye bilkul sab again second time and with for total amount am an a all thanks thank you bhai ordering all right alright place'.split(' '));
const PHRASES = /^(go ahead|do it|place (it|the order|order|my order)|order (it|kar do|kardo|karo)|kar do|kardo|looks good|sounds good|perfect|confirm (it|order|the order)|book it|mangwa do|mangwa lo|bhej do|👍|✅)( please| now| bhai)*$/;

const HINGLISH = /\b(kuch|khana|chahiye|hai|hain|mujhe|mera|meri|karo|kardo|andar|nahi|aur|wala|wali|mangwa\w*|dikhao|accha|acha|bhai|jaldi|teekha|kya|do na|kar do|haan|ke liye)\b/i;

export function languageOf(message: string): string {
  if (/[\u0900-\u097f]/.test(message)) return 'Hindi in Devanagari script';
  return HINGLISH.test(message) ? 'Hinglish: Hindi words in Latin script' : 'English';
}

/** Asks to change what is in the cart, in English or Hinglish. */
export const asksForEdit = (message: string) => /\b(swap|replace|change|remove|make (?:it|that|them)|instead of|add|badal\w*|hata\w*|ek aur|one more)\b/i.test(message);

/** True only for a plain yes. Anything with an extra request in it is not a yes. */
export function isPlainYes(message: string): boolean {
  const t = message.toLowerCase().normalize('NFKC').replace(/['’]/g, '').replace(/[.,!?;:₹\-–—()"]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || message.includes('?')) return false;
  if (PHRASES.test(t)) return true;
  const w = t.split(' ');
  return w.length <= 10 && w.some((x) => YES.has(x)) && w.every((x) => YES.has(x) || FILLER.has(x));
}

/** Asks to see the bill or to check out. It only ever leads to a preview, never to an order. */
export function wantsBill(message: string): boolean {
  return /^\s*(please )?((show|see|give)( me)?( the| my)? (bill|total|preview|order summary)|check ?out|(place|confirm)( the| my)? order|order (it|now|kar do|kardo)|bill (dikhao|please))[\s.!]*$/i.test(message);
}

export function isPlainNo(message: string): boolean {
  return /^\s*(no|nope|nah|nahi|nahin|mat karo|not now|stop|cancel( it)?|don'?t|rehne do|leave it)( thanks| thank you| please)?[\s.!]*$/i.test(message);
}
