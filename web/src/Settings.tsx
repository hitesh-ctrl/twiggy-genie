import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Me, type Meta } from './api.ts';
import { ProfileFields, readProfile } from './ProfileFields.tsx';

export function Settings({ me, meta, onClose, onMe }: { me: Me; meta: Meta; onClose: () => void; onMe: (me: Me | null) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [note, setNote] = useState('');
  const [token, setToken] = useState('');
  useEffect(() => { ref.current?.showModal(); }, []);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    try {
      const next = await api<Me>('/me', 'PATCH', readProfile(new FormData(e.currentTarget)));
      onMe({ ...next, usuals: me.usuals });
      setNote('Profile saved.');
    } catch (err) {
      setNote((err as Error).message);
    }
  }
  async function connect() {
    try {
      setToken((await api<{ token: string }>('/me/mcp-token', 'POST')).token);
    } catch (err) {
      setNote((err as Error).message);
    }
  }
  const snippet = JSON.stringify({ mcpServers: { twiggy: { url: `${location.origin}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);

  return (
    <dialog ref={ref} onClose={onClose}>
      <form onSubmit={save}>
        <h2>Your profile</h2>
        <ProfileFields cities={meta.cities} value={me.profile} />
        <p role="status" className="note">{note}</p>
        <button className="primary">Save profile</button>
      </form>
      <section>
        <h2>Connect an assistant</h2>
        <p>Order from Cursor, Claude or any app that supports MCP. A new token replaces the old one.</p>
        {token ? <><p>Copy this now. The token is shown only once and lasts 30 days.</p><pre>{snippet}</pre></> : <button onClick={connect}>Create token</button>}
      </section>
      <div className="row end">
        <button className="link" onClick={() => api('/auth/logout', 'POST').then(() => onMe(null))}>Log out</button>
        <button onClick={() => ref.current?.close()}>Close</button>
      </div>
    </dialog>
  );
}
