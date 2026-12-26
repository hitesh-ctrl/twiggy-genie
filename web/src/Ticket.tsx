import { useState } from 'react';
import { api, type Cart, type Preview } from './api.ts';
import { VegMark } from './bits.tsx';

/** The live cart, drawn as a kitchen order ticket. */
export function Ticket(props: { cart?: Cart; preview?: Preview; busy: boolean; onYes: () => void; onBill: () => void; onQuantity: (id: string, q: number) => Promise<void>; onShare: () => void }) {
  const { cart, preview, busy } = props;
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const has = Boolean(cart?.items.length);

  async function share() {
    try {
      const { share_token } = await api<{ share_token: string }>('/cart/share', 'POST');
      props.onShare();
      const url = `${location.origin}/g/${share_token}`;
      await navigator.clipboard?.writeText(url).catch(() => {});
      setNote(`Link copied: ${url}`);
    } catch (e) {
      setNote((e as Error).message);
    }
  }
  const change = (id: string, q: number) => props.onQuantity(id, q).catch((e) => setNote(e.message));

  return (
    <aside className={`cart ${open ? 'open' : ''}`} aria-label="Cart">
      <button className="peek" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>{has ? `${cart!.items.reduce((n, i) => n + i.quantity, 0)} in cart` : 'Cart is empty'}</span>{has && <span>₹{cart!.total}</span>}
      </button>
      <div className="ticket">
        {!has ? <><h2>Your cart</h2><p>Ask Genie for something and it will show up here.</p></> : (
          <>
            <h2>{cart!.restaurant!.name}</h2>
            <ul>
              {cart!.items.map((i) => (
                <li key={i.dish_id + i.added_by}>
                  <VegMark type={i.veg_type} />
                  <span className="dish">{i.name}{i.added_by && <small>{i.added_by}</small>}</span>
                  <span className="qty">
                    <button onClick={() => change(i.dish_id, i.quantity - 1)} disabled={busy} aria-label={`One less ${i.name}`}>−</button>
                    {i.quantity}
                    <button onClick={() => change(i.dish_id, i.quantity + 1)} disabled={busy} aria-label={`One more ${i.name}`}>+</button>
                  </span>
                  <span className="price">₹{i.line_total}</span>
                </li>
              ))}
            </ul>
            <p className="total"><span>Total</span><span>₹{cart!.total}</span></p>
            <p className="eta">Arrives in about {cart!.eta_minutes} minutes</p>
            {[...cart!.problems, ...(preview?.warnings ?? [])].map((w) => <p key={w} className="warn">{w}</p>)}
            {preview ? <button className="primary" onClick={props.onYes} disabled={busy}>Yes, place this order</button>
              : <button className="primary" onClick={props.onBill} disabled={busy}>Show the bill</button>}
            <button className="link" onClick={share}>Invite friends to add dishes</button>
          </>
        )}
        {note && <p className="note" role="status">{note}</p>}
      </div>
    </aside>
  );
}
