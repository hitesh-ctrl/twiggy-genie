import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, streamChat, type Cart, type Me, type Message, type Meta, type Order, type Part } from './api.ts';
import { OrderCard, ToolLine } from './bits.tsx';
import { Settings } from './Settings.tsx';
import { Ticket } from './Ticket.tsx';
import { canListen, canSpeak, speak, useListening } from './voice.ts';

const IDEAS: Record<string, string[]> = {
  breakfast: ['Dosa or idli that gets here in 30 minutes', 'A light breakfast under ₹200'],
  lunch: ['A filling thali under ₹300', 'Biryani from a place rated 4 or more'],
  'evening snack': ['Samosa or chaat with chai', 'Something crunchy under ₹150'],
  dinner: ['Something spicy under ₹300 in 30 minutes', 'Dinner for two under ₹700'],
  'late night': ['What is still open and quick?', 'Something sweet under ₹200'],
};

export function Genie({ me, meta, onMe }: { me: Me; meta: Meta; onMe: (me: Me | null) => void }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversation, setConversation] = useState<string>();
  const [cart, setCart] = useState<Cart>();
  const [orders, setOrders] = useState<Record<string, Order>>({});
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [aloud, setAloud] = useState(false);
  const [settings, setSettings] = useState(false);
  const [edited, setEdited] = useState(false);
  const [shared, setShared] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const seen = useCallback((o: Order) => setOrders((all) => ({ ...all, [o.order_id]: o })), []);

  useEffect(() => {
    api<Cart>('/cart').then(setCart).catch(() => {});
    api<Order[]>('/orders').then((all) => all.forEach(seen)).catch(() => {});
    api<{ id: string; transcript: Message[] } | null>('/chat/latest').then((c) => {
      if (c) { setConversation(c.id); setMessages(c.transcript); }
    }).catch(() => {});
  }, [seen]);

  // Listen only while an order is moving or friends may be adding dishes.
  const live = shared || Object.values(orders).some((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
  useEffect(() => {
    if (!live) return;
    const events = new EventSource('/api/events');
    events.onmessage = (e) => {
      const d = JSON.parse(e.data);
      if (d.type === 'order') seen(d.order);
      if (d.type === 'cart') setCart(d.cart);
    };
    return () => events.close();
  }, [live, seen]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [messages]);

  const editReply = (fn: (parts: Part[]) => Part[]) =>
    setMessages((all) => [...all.slice(0, -1), { role: 'assistant', parts: fn(all.at(-1)!.parts) }]);

  async function send(text: string) {
    if (!text.trim() || busy) return;
    setDraft('');
    setBusy(true);
    setEdited(false);
    setMessages((all) => [...all, { role: 'user', parts: [{ type: 'text', text }] }, { role: 'assistant', parts: [] }]);
    let said = '';
    try {
      await streamChat(text, conversation, (e) => {
        if (e.type === 'conversation') setConversation(e.id);
        else if (e.type === 'cart') setCart(e.cart);
        else if (e.type === 'text') {
          said += e.delta;
          editReply((p) => {
            const last = p.at(-1);
            return last?.type === 'text' ? [...p.slice(0, -1), { type: 'text', text: last.text + e.delta }] : [...p, { type: 'text', text: e.delta }];
          });
        } else if (e.type === 'retract') {
          said = '';
          editReply((p) => p.filter((x) => x.type !== 'text'));
        } else if (e.type === 'tool_start') editReply((p) => [...p, { type: 'tool', id: e.id, name: e.name, input: e.input }]);
        else if (e.type === 'tool_end') editReply((p) => p.map((x) => (x.type === 'tool' && x.id === e.id ? { ...x, ok: e.ok, ms: e.ms, summary: e.output?.error?.message } : x)));
        else if (e.type === 'preview') editReply((p) => [...p, { type: 'preview', preview: e.preview }]);
        else if (e.type === 'order') { seen(e.order); editReply((p) => [...p, { type: 'order', order: e.order }]); api<Cart>('/cart').then(setCart); }
        else if (e.type === 'error') editReply((p) => [...p, { type: 'error', message: e.message }]);
      });
      if (aloud && said) speak(said);
    } catch (err) {
      editReply((p) => [...p, { type: 'error', message: (err as Error).message }]);
    } finally {
      setBusy(false);
    }
  }

  const voice = useListening((text, final) => {
    setDraft(text);
    if (final) void send(text);
  });

  async function changeQuantity(dishId: string, quantity: number) {
    setCart(await api<Cart>(`/cart/items/${encodeURIComponent(dishId)}`, 'PATCH', { quantity }));
    setEdited(true); // The bill on screen no longer matches, so it has to be shown again.
  }
  async function cancel(id: string) {
    try {
      seen(await api<Order>(`/orders/${id}/cancel`, 'POST'));
    } catch (e) {
      setMessages((all) => [...all, { role: 'assistant', parts: [{ type: 'error', message: (e as Error).message }] }]);
    }
  }

  const usual = me.usuals?.[0];
  const ideas = [...(usual ? [`My usual from ${usual.restaurant_name}`] : []), ...(IDEAS[meta.day_part] ?? []), 'Kuch accha khana hai, ₹250 ke andar'];
  const last = messages.at(-1);
  const awaiting = !busy && !edited && last?.role === 'assistant' && cart?.items.length
    ? last.parts.findLast((p) => p.type === 'preview')?.preview : undefined;

  return (
    <div className="app">
      <header>
        <p className="brand">Twiggy Genie</p>
        <nav>
          {canSpeak && <button onClick={() => setAloud(!aloud)} aria-pressed={aloud}>{aloud ? 'Voice on' : 'Voice off'}</button>}
          {messages.length > 0 && <button onClick={() => { setMessages([]); setConversation(undefined); }} disabled={busy}>New chat</button>}
          <button onClick={() => setSettings(true)}>{me.name.split(' ')[0]}</button>
        </nav>
      </header>
      <main className="chat">
        <div className="log">
          {!meta.genie.ready && <p className="error">Genie has no model key yet, so chat replies are off. The menu, cart and MCP server still work.</p>}
          {!messages.length && (
            <section className="welcome">
              <h1>What are you in the mood for, {me.name.split(' ')[0]}?</h1>
              <ul>{ideas.map((t) => <li key={t}><button onClick={() => send(t)}>{t}</button></li>)}</ul>
            </section>
          )}
          {messages.map((m, n) => (
            <article key={n} className={m.role}>
              {m.parts.map((p, i) =>
                p.type === 'text' ? (p.text.trim() ? <p key={i} className="say">{p.text.trim()}</p> : null)
                : p.type === 'tool' ? <ToolLine key={i} part={p} />
                : p.type === 'order' ? <OrderCard key={i} order={orders[p.order.order_id] ?? p.order} onCancel={cancel} />
                : p.type === 'error' ? <p key={i} className="error" role="alert">{p.message}</p>
                : <p key={i} className="bill">{p.preview.items.map((x) => `${x.quantity} × ${x.name}`).join(', ')} from {p.preview.restaurant?.name}. <strong>₹{p.preview.total}</strong>, about {p.preview.eta_minutes} min{p.preview.warnings.map((w) => <span key={w} className="warn">{w}</span>)}</p>)}
              {busy && n === messages.length - 1 && !m.parts.length && <p className="thinking">Genie is looking</p>}
            </article>
          ))}
          <div ref={end} />
        </div>
        <form className="ask" onSubmit={(e: FormEvent) => { e.preventDefault(); void send(draft); }}>
          <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Tell Genie what you want" aria-label="Message Genie" maxLength={2000} autoFocus />
          {canListen && <button type="button" onClick={voice.toggle} aria-pressed={voice.listening}>{voice.listening ? 'Stop' : 'Speak'}</button>}
          <button className="primary" disabled={busy || !draft.trim()}>Send</button>
        </form>
      </main>
      <Ticket cart={cart} preview={awaiting} busy={busy} onYes={() => send('yes')} onBill={() => send('Show the bill')} onQuantity={changeQuantity} onShare={() => setShared(true)} />
      {settings && <Settings me={me} meta={meta} onClose={() => setSettings(false)} onMe={onMe} />}
    </div>
  );
}
