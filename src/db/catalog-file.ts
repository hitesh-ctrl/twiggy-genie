import { readFile } from 'node:fs/promises';
import type { VegType } from '../commerce/policy.ts';

/** The dataset's own field names, as described in data/README.md. */
export interface CatalogRestaurant {
  id: string; name: string; city: string; cuisine: string; description: string; lat: number; lng: number;
  rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface CatalogDish {
  id: string; restaurant_id: string; name: string; veg_type: VegType; jain_friendly: boolean; spice_level: number;
  allergens: string[]; price: number; prep_minutes: number; rating: number;
}
export interface Catalog { restaurants: CatalogRestaurant[]; dishes: CatalogDish[] }

const read = async (name: string) => JSON.parse(await readFile(new URL(`../../data/${name}`, import.meta.url), 'utf8'));

export const loadCatalog = async (): Promise<Catalog> => ({ restaurants: await read('restaurants.json'), dishes: await read('dishes.json') });
