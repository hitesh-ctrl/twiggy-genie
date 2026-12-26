/**
 * Diet and allergen rules. Pure functions, used by search, cart, preview and order
 * placement, so there is one definition of "safe for this user".
 */
export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

export type VegType = 'veg' | 'egg' | 'nonveg';

export interface DishFacts {
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
}
export interface Rules {
  diet: Diet;
  allergens: string[];
}
export interface Violation {
  code: 'ALLERGEN' | 'DIET';
  message: string;
}

/** Canonical allergen -> words people and data use for it. */
const ALLERGEN_WORDS: Record<string, string[]> = {
  peanut: ['peanut', 'groundnut', 'moongphali', 'mungfali'],
  tree_nut: ['tree nut', 'treenut', 'cashew', 'kaju', 'almond', 'badam', 'walnut', 'akhrot', 'pistachio', 'pista', 'hazelnut'],
  dairy: ['dairy', 'milk', 'lactose', 'doodh', 'cheese', 'paneer', 'butter', 'ghee', 'curd', 'dahi', 'cream'],
  gluten: ['gluten', 'wheat', 'maida', 'atta'],
  egg: ['egg', 'anda'],
  soy: ['soy', 'soya', 'soybean', 'tofu'],
  shellfish: ['shellfish', 'crustacean', 'prawn', 'shrimp', 'crab', 'lobster', 'jhinga'],
  fish: ['fish', 'machli', 'machhi'],
  sesame: ['sesame', 'til', 'tahini'],
  mustard: ['mustard', 'sarson'],
};

const tidy = (s: string) => s.toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
const hasWord = (text: string, word: string) => new RegExp(`(^|[^a-z])${word}(s|es)?([^a-z]|$)`).test(text);

/** Maps free text such as "Peanuts" or "nuts" to canonical names. Unknown text is kept, never dropped. */
export function canonicalAllergens(input: string[]): string[] {
  const out = new Set<string>();
  for (const raw of input) {
    const text = tidy(raw);
    if (!text || text === 'none') continue;
    // A bare "nut" could mean either kind, so take the cautious reading.
    if (/^(nut|nuts|all nuts|any nuts)$/.test(text)) {
      out.add('peanut').add('tree_nut');
      continue;
    }
    const hits = Object.entries(ALLERGEN_WORDS).filter(
      ([key, words]) => tidy(key) === text || words.some((w) => hasWord(text, w)),
    );
    if (hits.length) hits.forEach(([key]) => out.add(key));
    else out.add(text);
  }
  return [...out].sort();
}

/** Every allergen word found in a sentence, already canonical. */
export function allergensInText(text: string): string[] {
  const t = tidy(text);
  const found = Object.entries(ALLERGEN_WORDS)
    .filter(([key, words]) => hasWord(t, tidy(key)) || words.some((w) => hasWord(t, w)))
    .map(([key]) => key);
  if (/(^|[^a-z])nuts?([^a-z]|$)/.test(t) && !found.includes('peanut') && !found.includes('tree_nut')) found.push('peanut', 'tree_nut');
  return [...new Set(found)].sort();
}

const STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };

/** Per-order rules may only tighten the profile, never loosen it. */
export function strictestDiet(a: Diet, b?: Diet | null): Diet {
  return b && STRICTNESS[b] > STRICTNESS[a] ? b : a;
}

export function violations(dish: DishFacts, rules: Rules): Violation[] {
  const out: Violation[] = [];
  const declared = canonicalAllergens(dish.allergens);
  const name = tidy(dish.name);
  for (const allergen of canonicalAllergens(rules.allergens)) {
    // Data can be incomplete, so a dish that names the allergen is blocked even when the list omits it.
    const named = (ALLERGEN_WORDS[allergen] ?? [allergen]).some((w) => hasWord(name, w));
    const viaEgg = allergen === 'egg' && dish.veg_type === 'egg';
    if (declared.includes(allergen) || named || viaEgg) {
      out.push({ code: 'ALLERGEN', message: `${dish.name} contains ${allergen.replace('_', ' ')}, which must be avoided.` });
    }
  }
  const { diet } = rules;
  const breaksDiet =
    diet === 'nonveg' ? false
    : diet === 'eggetarian' ? dish.veg_type === 'nonveg'
    : diet === 'veg' ? dish.veg_type !== 'veg'
    : dish.veg_type !== 'veg' || !dish.jain_friendly;
  if (breaksDiet) {
    const label = { veg: 'vegetarian', jain: 'Jain', eggetarian: 'eggetarian', nonveg: 'non-veg' }[diet];
    out.push({ code: 'DIET', message: `${dish.name} does not fit a ${label} diet.` });
  }
  return out;
}
