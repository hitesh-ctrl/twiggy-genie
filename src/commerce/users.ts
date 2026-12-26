import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Db, Queryable } from '../db/index.ts';
import { AppError } from '../errors.ts';
import { canonicalAllergens, type Diet } from './policy.ts';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export interface Profile {
  diet: Diet;
  allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
}
export interface User {
  id: string;
  name: string;
  email: string | null;
  profile: Profile;
}
export interface ProfileInput {
  diet: Diet;
  allergens: string[];
  city: string;
  address?: string;
  budget: number;
}
export type TokenKind = 'session' | 'mcp' | 'eval';

async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${(await scrypt(password, salt, 64)).toString('hex')}`;
}
async function verifyPassword(password: string, stored: string) {
  const [, salt = '', hash = ''] = stored.split('$');
  const expected = Buffer.from(hash, 'hex');
  const actual = await scrypt(password, Buffer.from(salt, 'hex'), 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
const DUMMY_HASH = await hashPassword(randomUUID());
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

export async function listCities(db: Queryable) {
  return db.query<{ city: string; lat: number; lng: number }>(
    'SELECT city, avg(lat)::float8 AS lat, avg(lng)::float8 AS lng FROM restaurants GROUP BY city ORDER BY city',
  );
}

const CITY_ALIASES: Record<string, string> = {
  bangalore: 'bengaluru', bengaluru: 'bangalore', bombay: 'mumbai', mumbai: 'bombay', madras: 'chennai', chennai: 'madras',
  'new delhi': 'delhi', delhi: 'new delhi', calcutta: 'kolkata', kolkata: 'calcutta', gurgaon: 'gurugram', gurugram: 'gurgaon',
};

async function resolveCity(db: Queryable, input: string) {
  const cities = await listCities(db);
  const wanted = input.trim().toLowerCase();
  const hit = cities.find((c) => [wanted, CITY_ALIASES[wanted]].includes(c.city.toLowerCase()));
  if (!hit) throw new AppError('UNKNOWN_CITY', `Twiggy does not deliver in "${input}" yet. Cities: ${cities.map((c) => c.city).join(', ')}.`);
  return hit;
}

async function saveProfile(q: Queryable, userId: string, p: ProfileInput) {
  // Without a geocoder, an address is placed at the centre of its city's restaurants.
  const place = await resolveCity(q, p.city);
  await q.query(
    `INSERT INTO profiles (user_id, diet, allergens, city, address, lat, lng, budget) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (user_id) DO UPDATE SET diet=$2, allergens=$3, city=$4, address=$5, lat=$6, lng=$7, budget=$8`,
    [userId, p.diet, canonicalAllergens(p.allergens), place.city, p.address?.trim() || `${place.city} city centre`, place.lat, place.lng, p.budget],
  );
}

export async function createUser(db: Db, input: { name: string; email?: string; password?: string; isEval?: boolean; profile: ProfileInput }) {
  const id = `usr_${randomUUID()}`;
  const email = input.email?.trim().toLowerCase() ?? null;
  const hash = input.password ? await hashPassword(input.password) : null;
  await db.tx(async (q) => {
    const added = await q.query(
      'INSERT INTO users (id, email, password_hash, name, is_eval) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (email) DO NOTHING RETURNING id',
      [id, email, hash, input.name.trim(), input.isEval ?? false],
    );
    if (!added.length) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists. Log in instead.', 409);
    await saveProfile(q, id, input.profile);
  });
  return getUser(db, id);
}

export async function login(db: Db, email: string, password: string) {
  const [row] = await db.query<{ id: string; password_hash: string | null }>(
    'SELECT id, password_hash FROM users WHERE email = $1', [email.trim().toLowerCase()],
  );
  // Always do the hash work, so response time does not reveal which emails exist.
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row?.password_hash || !ok) throw new AppError('BAD_LOGIN', 'Email or password is incorrect.', 401);
  return getUser(db, row.id);
}

export async function getUser(db: Queryable, id: string): Promise<User> {
  const [r] = await db.query<{ id: string; name: string; email: string | null } & Profile>(
    `SELECT u.id, u.name, u.email, p.diet, p.allergens, p.city, p.address, p.lat, p.lng, p.budget
     FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [id],
  );
  if (!r) throw new AppError('NOT_FOUND', 'User not found.', 404);
  const { id: _, name, email, ...profile } = r;
  return { id, name, email, profile };
}

export async function updateProfile(db: Db, userId: string, patch: Partial<ProfileInput>) {
  const { profile } = await getUser(db, userId);
  await saveProfile(db, userId, { ...profile, ...patch });
  return getUser(db, userId);
}

export async function issueToken(db: Queryable, userId: string, kind: TokenKind, ttlSeconds: number) {
  const token = `twg_${kind}_${randomBytes(32).toString('base64url')}`;
  await db.query(`INSERT INTO tokens (token_hash, user_id, kind, expires_at) VALUES ($1,$2,$3, now() + make_interval(secs => $4))`, [
    tokenHash(token), userId, kind, ttlSeconds,
  ]);
  return token;
}

export async function userForToken(db: Queryable, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  const [row] = await db.query<{ user_id: string }>('SELECT user_id FROM tokens WHERE token_hash = $1 AND expires_at > now()', [tokenHash(token)]);
  return row ? getUser(db, row.user_id) : null;
}

export const revokeToken = (db: Queryable, token: string) => db.query('DELETE FROM tokens WHERE token_hash = $1', [tokenHash(token)]);
export const revokeMcpTokens = (db: Queryable, userId: string) => db.query("DELETE FROM tokens WHERE user_id = $1 AND kind = 'mcp'", [userId]);
