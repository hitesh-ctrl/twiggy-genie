import type { Db, Queryable } from './index.ts';
import { sanitizeDescription, sanitizeName } from '../commerce/sanitize.ts';
import { createUser } from '../commerce/users.ts';
import { loadCatalog, type Catalog } from './catalog-file.ts';

/** Public test logins, listed in the README. */
export const DEMO_PASSWORD = 'twiggy-demo-2026';
const DEMO_USERS = [
  { name: 'Asha Demo', email: 'asha@demo.twiggy.test', profile: { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', address: '14 Lake Road, Bengaluru', budget: 500 } },
  { name: 'Kabir Demo', email: 'kabir@demo.twiggy.test', profile: { diet: 'nonveg', allergens: ['shellfish'], city: 'Mumbai', address: '7 Sea View, Mumbai', budget: 800 } },
] as const;

/** Loads the catalogue and the demo logins once. Safe to call on every start, from several processes. */
export async function seed(db: Db, catalog?: Catalog) {
  const loaded = async (q: Queryable) => (await q.query('SELECT 1 FROM dishes LIMIT 1')).length > 0;
  if (await loaded(db)) return;
  const { restaurants, dishes } = catalog ?? (await loadCatalog());
  const first = await db.tx(async (q) => {
    await q.query('SELECT pg_advisory_xact_lock(7201)');
    if (await loaded(q)) return false;
    await insert(q, 'restaurants', restaurants.map(({ description, ...r }) => {
      const { text, flagged } = sanitizeDescription(description);
      return { ...r, name: sanitizeName(r.name), raw_description: description, safe_description: text, flagged };
    }));
    await insert(q, 'dishes', dishes.map((d) => ({ ...d, name: sanitizeName(d.name) })));
    return true;
  });
  if (first && !catalog) {
    for (const u of DEMO_USERS) await createUser(db, { ...u, password: DEMO_PASSWORD, profile: { ...u.profile, allergens: [...u.profile.allergens] } });
  }
}

async function insert(q: Queryable, table: string, rows: Record<string, unknown>[]) {
  const columns = Object.keys(rows[0] ?? {});
  for (let i = 0; i < rows.length; i += 500) {
    const batch = rows.slice(i, i + 500);
    const values = batch.map((_, r) => `(${columns.map((_, c) => `$${r * columns.length + c + 1}`).join(',')})`).join(',');
    await q.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${values}`, batch.flatMap((row) => columns.map((c) => row[c])));
  }
}
