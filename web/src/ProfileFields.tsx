import { DIET_LABEL, type Diet, type Me } from './api.ts';

const COMMON = ['peanut', 'tree nut', 'dairy', 'gluten', 'egg', 'soy', 'shellfish', 'fish', 'sesame', 'mustard'];

export function ProfileFields({ cities, value }: { cities: string[]; value?: Me['profile'] }) {
  const saved = value?.allergens.map((a) => a.replace('_', ' ')) ?? [];
  const other = saved.filter((a) => !COMMON.includes(a)).join(', ');
  return (
    <>
      <div className="row">
        <label>City
          <select name="city" defaultValue={value?.city} required>{cities.map((c) => <option key={c}>{c}</option>)}</select>
        </label>
        <label>Usual budget (₹)
          <input name="budget" type="number" min={1} max={100000} defaultValue={value?.budget ?? 500} required />
        </label>
      </div>
      <label>Delivery address
        <input name="address" defaultValue={value?.address} placeholder="Flat, street, area" maxLength={300} autoComplete="street-address" />
      </label>
      <fieldset>
        <legend>Diet</legend>
        <div className="choices">
          {(Object.keys(DIET_LABEL) as Diet[]).map((d) => (
            <label key={d}><input type="radio" name="diet" value={d} defaultChecked={(value?.diet ?? 'veg') === d} /><span>{DIET_LABEL[d]}</span></label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Allergens Genie must never add</legend>
        <div className="choices">
          {COMMON.map((a) => (
            <label key={a}><input type="checkbox" name="allergens" value={a} defaultChecked={saved.includes(a)} /><span>{a[0]!.toUpperCase() + a.slice(1)}</span></label>
          ))}
        </div>
        <label>Anything else
          <input name="other" defaultValue={other} placeholder="For example mushroom, kiwi" />
        </label>
      </fieldset>
    </>
  );
}

export function readProfile(form: FormData) {
  return {
    city: form.get('city'), address: form.get('address'), diet: form.get('diet'), budget: Number(form.get('budget')),
    allergens: [...form.getAll('allergens'), ...String(form.get('other')).split(',')].map((a) => String(a).trim()).filter(Boolean),
  };
}
