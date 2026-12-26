import type { Order, Part, Status, VegType } from './api.ts';

const VEG_LABEL = { veg: 'Veg', egg: 'Contains egg', nonveg: 'Non-veg' };
/** The square-and-dot mark that Indian packaging uses: green for veg, red for non-veg. Egg gets yellow. */
export const VegMark = ({ type }: { type: VegType }) => <span className={`mark ${type}`} role="img" aria-label={VEG_LABEL[type]} />;
export const Spice = ({ level }: { level: number }) => (level > 0 ? <span className="spice" role="img" aria-label={`Spice level ${level}`}>{'🌶'.repeat(Math.min(level, 5))}</span> : null);

const s = (v: unknown) => String(v ?? '');

/** Turns a tool call into a sentence a customer can follow. */
function describe(name: string, i: Record<string, unknown>): string {
  switch (name) {
    case 'search_restaurants': {
      const bits = [
        i.query || i.cuisine ? `for ${[i.query, i.cuisine].filter(Boolean).map(s).join(', ')}` : '', i.diet || i.veg_only ? `(${s(i.diet ?? 'veg')} only)` : '',
        i.min_spice ? 'spicy' : '', i.max_price ? `under ₹${s(i.max_price)}` : '', i.max_eta_minutes ? `within ${s(i.max_eta_minutes)} min` : '',
        Array.isArray(i.exclude_allergens) && i.exclude_allergens.length ? `without ${i.exclude_allergens.map((a) => s(a).replace('_', ' ')).join(', ')}` : '',
      ].filter(Boolean);
      return `Searched restaurants ${bits.join(', ')}`.trim();
    }
    case 'get_menu': return 'Read the menu';
    case 'add_to_cart': return `Added ${s(i.quantity ?? 1)} to the cart`;
    case 'update_cart_item': return i.quantity === 0 ? 'Removed a dish' : `Changed the quantity to ${s(i.quantity)}`;
    case 'view_cart': return 'Checked the cart';
    case 'preview_order': return 'Prepared the bill';
    case 'place_order': return 'Placed the order';
    case 'track_order': return 'Checked the order';
    case 'cancel_order': return 'Cancelled the order';
    case 'get_preferences': return 'Looked up your usual orders';
    default: return name;
  }
}

export function ToolLine({ part }: { part: Extract<Part, { type: 'tool' }> }) {
  const state = part.ok === undefined ? 'running' : part.ok ? 'ok' : 'blocked';
  const failed = part.ok === false;
  return (
    <details className={`tool ${state}`}>
      <summary>{failed ? part.summary ?? 'That did not work' : describe(part.name, part.input)}{part.ms !== undefined && <span className="ms">{part.ms} ms</span>}</summary>
      <pre>{part.name} {JSON.stringify(part.input, null, 1)}</pre>
    </details>
  );
}

const STEPS: { status: Status; label: string }[] = [
  { status: 'PLACED', label: 'Placed' }, { status: 'ACCEPTED', label: 'Accepted' }, { status: 'PREPARING', label: 'Cooking' },
  { status: 'OUT_FOR_DELIVERY', label: 'On the way' }, { status: 'DELIVERED', label: 'Delivered' },
];

export function OrderCard({ order, onCancel }: { order: Order; onCancel: (id: string) => void }) {
  const at = STEPS.findIndex((x) => x.status === order.status);
  const cancelled = order.status === 'CANCELLED';
  return (
    <div className="order" role="status">
      <p><strong>{order.restaurant.name}</strong> ₹{order.total}</p>
      {cancelled ? <p>This order is cancelled.</p> : (
        <ol>{STEPS.map((x, n) => <li key={x.status} className={n < at ? 'past' : n === at ? 'now' : ''} aria-current={n === at ? 'step' : undefined}>{x.label}</li>)}</ol>
      )}
      {!cancelled && order.status !== 'DELIVERED' && <p>About {order.eta_minutes} minutes left</p>}
      {order.can_cancel && <button className="link" onClick={() => onCancel(order.order_id)}>Cancel order</button>}
    </div>
  );
}
