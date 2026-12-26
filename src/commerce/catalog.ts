import type { Queryable } from '../db/index.ts';
import { AppError } from '../errors.ts';
import { distanceKm, travelMinutes } from './geo.ts';
import { strictestDiet, violations, type Diet, type Rules, type VegType } from './policy.ts';
import type { User } from './users.ts';

/** A dish joined with its restaurant. */
export interface CatalogRow {
  dish_id: string; name: string; veg_type: VegType; jain_friendly: boolean; spice_level: number; allergens: string[];
  price: number; prep_minutes: number; dish_rating: number;
  restaurant_id: string; restaurant_name: string; restaurant_description: string; city: string; cuisine: string;
  restaurant_rating: number; lat: number; lng: number; open_hours: string; is_open: boolean;
}

const SELECT = `
  SELECT d.id AS dish_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating AS dish_rating,
         r.id AS restaurant_id, r.name AS restaurant_name, r.safe_description AS restaurant_description, r.city, r.cuisine,
         r.rating AS restaurant_rating, r.lat, r.lng, r.open_hours, r.is_open
  FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id`;

export const loadDishes = (q: Queryable, ids: string[]) => q.query<CatalogRow>(`${SELECT} WHERE d.id = ANY($1::text[])`, [ids]);

export interface SearchFilters {
  query?: string;
  cuisine?: string;
  veg_only?: boolean;
  diet?: Diet;
  exclude_allergens?: string[];
  min_price?: number;
  max_price?: number;
  min_rating?: number;
  min_spice?: number;
  max_spice?: number;
  max_eta_minutes?: number;
  include_closed?: boolean;
  sort_by?: 'best_match' | 'rating' | 'price' | 'eta';
  limit?: number;
}

export function rulesFor(user: User, extra: { diet?: Diet | null; allergens?: string[] } = {}): Rules {
  return {
    diet: strictestDiet(user.profile.diet, extra.diet),
    allergens: [...user.profile.allergens, ...(extra.allergens ?? [])],
  };
}

const dishView = (d: CatalogRow, travel: number) => ({
  dish_id: d.dish_id,
  name: d.name,
  price: d.price,
  veg_type: d.veg_type,
  jain_friendly: d.jain_friendly,
  spice_level: d.spice_level,
  allergens: d.allergens,
  rating: d.dish_rating,
  prep_minutes: d.prep_minutes,
  eta_minutes: d.prep_minutes + travel,
});

const restaurantView = (d: CatalogRow, km: number) => ({
  restaurant_id: d.restaurant_id,
  name: d.restaurant_name,
  city: d.city,
  cuisine: d.cuisine,
  rating: d.restaurant_rating,
  is_open: d.is_open,
  open_hours: d.open_hours,
  distance_km: Math.round(km * 10) / 10,
  description: d.restaurant_description,
});

// Words that describe a filter or a mood, not a dish name.
const STOP = new Set(('a an the some something anything and or with without for me i my to of in food foods dish dishes meal item items restaurant restaurants place from order get want ' +
  'spicy mild hot veg vegetarian nonveg non jain egg-free breakfast lunch dinner snack light nice good tasty best cheap under below free').split(' '));
const SYNONYMS: Record<string, string> = { sweet: 'dessert', mithai: 'dessert', meetha: 'dessert', chat: 'chaat', briyani: 'biryani', biriyani: 'biryani', shrimp: 'prawn' };

export function words(text: string): string[] {
  return text.toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/)
    .filter((w) => w && !STOP.has(w))
    .map((w) => (w.length > 3 ? w.replace(/s$/, '') : w))
    .map((w) => SYNONYMS[w] ?? w);
}

const MEALS = /\b(food|khana|breakfast|lunch|dinner|snacks?|spicy|teekha|thali|meal)\b/i;

/** Whether a message holds something to search for: a dish or cuisine word from the catalogue, or a kind of meal. */
export async function isSearchable(db: Queryable, message: string): Promise<boolean> {
  if (MEALS.test(message)) return true;
  const wanted = words(message).filter((w) => w.length > 2);
  if (!wanted.length) return false;
  const known = await db.query<{ t: string }>('SELECT DISTINCT d.name AS t FROM dishes d UNION SELECT cuisine FROM restaurants UNION SELECT name FROM restaurants');
  const vocabulary = new Set(known.flatMap((k) => words(k.t)));
  return wanted.some((w) => vocabulary.has(w));
}

/** Share of the wanted words found among the others, 0 to 1. */
const share = (wanted: string[], among: string[]) =>
  wanted.filter((w) => among.some((h) => h === w || (w.length > 3 && h.startsWith(w)))).length / wanted.length;

/** How well a dish answers the query. 1 means every word matched. */
function matchScore(query: string[], d: CatalogRow): number {
  if (!query.length) return 1;
  const place = words(d.restaurant_name);
  // The full restaurant name, number included, picks that restaurant. Any other words then describe the dish.
  if (share(place, query) === 1) {
    const rest = query.filter((w) => !place.includes(w));
    return rest.length ? Math.max(0.5, share(rest, words(`${d.name} ${d.cuisine}`))) : 1;
  }
  // Names such as "Dosa House 41" say nothing about the menu, so a partial name match ranks low.
  return Math.max(share(query, words(`${d.name} ${d.cuisine}`)), share(query, place) * 0.4);
}

/** One entry per dish: "Masala Dosa (Large)" and "Masala Dosa (Combo)" would crowd out other choices. */
function distinct<T extends { d: CatalogRow }>(ranked: T[]): T[] {
  const seen = new Set<string>();
  return ranked.filter(({ d }) => {
    const base = d.name.replace(/ \((Regular|Large|Combo|Special)\)$/, '');
    return !seen.has(base) && seen.add(base);
  });
}

export async function searchRestaurants(db: Queryable, user: User, f: SearchFilters) {
  const rows = await db.query<CatalogRow>(`${SELECT} WHERE r.city = $1`, [user.profile.city]);
  const rules = rulesFor(user, { diet: strictestDiet(f.veg_only ? 'veg' : 'nonveg', f.diet), allergens: f.exclude_allergens });
  const query = words(f.query ?? '');
  const cuisine = words(f.cuisine ?? '');

  let hiddenForSafety = 0;
  const closed = new Set<string>();
  const hits: { d: CatalogRow; travel: number; km: number; score: number }[] = [];
  for (const d of rows) {
    const score = matchScore(query, d);
    if (score === 0) continue;
    if (cuisine.length && share(cuisine, words(d.cuisine)) < 1) continue;
    if (f.min_rating !== undefined && d.restaurant_rating < f.min_rating) continue;
    if (f.min_price !== undefined && d.price < f.min_price) continue;
    if (f.max_price !== undefined && d.price > f.max_price) continue;
    if (f.min_spice !== undefined && d.spice_level < f.min_spice) continue;
    if (f.max_spice !== undefined && d.spice_level > f.max_spice) continue;
    const km = distanceKm(user.profile, d);
    const travel = travelMinutes(km);
    if (f.max_eta_minutes !== undefined && d.prep_minutes + travel > f.max_eta_minutes) continue;
    if (violations(d, rules).length) {
      if (score === 1) hiddenForSafety++;
      continue;
    }
    if (!d.is_open && !f.include_closed) {
      if (score === 1) closed.add(d.restaurant_name);
      continue;
    }
    hits.push({ d, travel, km, score });
  }

  const exact = hits.filter((h) => h.score === 1);
  const used = exact.length ? exact : hits;
  // Someone who names no dish is asking for a meal, so desserts come last unless they were asked for.
  const late = (h: (typeof hits)[number]) => (!query.length && !cuisine.length && h.d.cuisine === 'Desserts' ? 5 : 0);
  const rank = (h: (typeof hits)[number]) =>
    f.sort_by === 'price' ? h.d.price
    : f.sort_by === 'eta' ? h.d.prep_minutes + h.travel
    : f.sort_by === 'rating' ? -h.d.restaurant_rating
    : late(h) - (h.score * 10 + h.d.dish_rating + h.d.restaurant_rating);
  used.sort((a, b) => rank(a) - rank(b) || b.d.dish_rating - a.d.dish_rating || a.d.dish_id.localeCompare(b.d.dish_id));

  const groups = new Map<string, typeof used>();
  for (const h of used) groups.set(h.d.restaurant_id, [...(groups.get(h.d.restaurant_id) ?? []), h]);
  const restaurants = [...groups.values()].slice(0, f.limit ?? 5).map((g) => {
    const { d, km, travel } = g[0]!;
    return {
      ...restaurantView(d, km),
      delivery_eta_minutes: Math.min(...g.map((h) => h.d.prep_minutes)) + travel,
      matching_dish_count: g.length,
      matching_dishes: distinct(g).slice(0, 4).map((h) => dishView(h.d, travel)),
    };
  });

  const notes: string[] = [];
  const cuisines = [...new Set(rows.map((d) => d.cuisine))].sort();
  if (cuisine.length && !cuisines.some((c) => share(cuisine, words(c)) === 1)) notes.push(`No "${f.cuisine}" restaurants in ${user.profile.city}. Cuisines here: ${cuisines.join(', ')}.`);
  else if (!restaurants.length) notes.push(`Nothing in ${user.profile.city} matches every filter. Cuisines here: ${cuisines.join(', ')}.`);
  else if (query.length && !exact.length) notes.push(`Nothing that fits the user's rules matches all of "${f.query}". These are only partial matches.`);
  if (hiddenForSafety) notes.push(`${hiddenForSafety} matching dishes are hidden because they break the user's diet or allergen rules.`);
  if (closed.size) notes.push(`Closed right now: ${[...closed].slice(0, 5).join(', ')}.`);
  return { restaurants, total_restaurants: groups.size, notes };
}

export async function getMenu(db: Queryable, user: User, restaurantId: string, extra: { diet?: Diet; allergens?: string[] } = {}) {
  const rows = await db.query<CatalogRow>(`${SELECT} WHERE r.id = $1 ORDER BY d.id`, [restaurantId]);
  const first = rows[0];
  if (!first) throw new AppError('RESTAURANT_NOT_FOUND', `No restaurant with id "${restaurantId}".`, 404);
  const rules = rulesFor(user, extra);
  const km = distanceKm(user.profile, first);
  const delivers = first.city === user.profile.city;
  return {
    restaurant: restaurantView(first, km),
    delivers_to_user: delivers,
    dishes: rows.map((d) => {
      const blocked = violations(d, rules).map((v) => v.message);
      return { ...dishView(d, travelMinutes(km)), can_order: first.is_open && delivers && !blocked.length, blocked_because: blocked };
    }),
  };
}
