import { useCallback, useEffect, useState } from 'react';
import { api, type VegType } from './api.ts';
import { Spice, VegMark } from './bits.tsx';

interface GroupData {
  host: string; restaurant: { name: string }; total: number;
  dishes: { dish_id: string; name: string; price: number; veg_type: VegType; spice_level: number }[];
  items: { name: string; quantity: number; added_by: string }[];
}

/** The page friends open from a shared link. No account needed. */
export function Group({ token }: { token: string }) {
  const [data, setData] = useState<GroupData>();
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const load = useCallback(() => api<GroupData>(`/group/${token}`).then(setData).catch((e) => setNote(e.message)), [token]);
  useEffect(() => void load(), [load]);

  async function add(dish_id: string, dish: string) {
    if (!name.trim()) return setNote('Enter your name first, so everyone knows whose dish it is.');
    try {
      await api(`/group/${token}/items`, 'POST', { dish_id, name: name.trim() });
      setNote(`${dish} added.`);
      await load();
    } catch (e) {
      setNote((e as Error).message);
    }
  }

  if (!data) return <p className="notice">{note || 'Opening the group order'}</p>;
  return (
    <main className="group">
      <h1>{data.host} is ordering from {data.restaurant.name}</h1>
      <p>Add what you want. {data.host} reviews and places the order.</p>
      <label>Your name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={30} /></label>
      <p role="status" className="note">{note}</p>
      <div className="group-cols">
        <ul className="menu">
          {data.dishes.map((d) => (
            <li key={d.dish_id}>
              <VegMark type={d.veg_type} /><span>{d.name} <Spice level={d.spice_level} /></span><span className="price">₹{d.price}</span>
              <button onClick={() => add(d.dish_id, d.name)} aria-label={`Add ${d.name}`}>Add</button>
            </li>
          ))}
        </ul>
        <aside className="ticket">
          <h2>In the cart</h2>
          <ul>{data.items.map((i, n) => <li key={n}><span>{i.quantity} × {i.name}</span><small>{i.added_by}</small></li>)}</ul>
          <p className="total"><span>Total</span><span>₹{data.total}</span></p>
        </aside>
      </div>
    </main>
  );
}
