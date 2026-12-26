import { useState, type FormEvent } from 'react';
import { api, type Me, type Meta } from './api.ts';
import { ProfileFields, readProfile } from './ProfileFields.tsx';

export function Auth({ meta, onMe }: { meta: Meta; onMe: (me: Me) => void }) {
  const [mode, setMode] = useState<'signup' | 'login'>('signup');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const signup = mode === 'signup';

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const who = { email: form.get('email'), password: form.get('password') };
    setBusy(true);
    setError('');
    try {
      onMe(signup ? await api('/auth/signup', 'POST', { ...who, name: form.get('name'), ...readProfile(form) }) : await api('/auth/login', 'POST', who));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  async function tryDemo() {
    setBusy(true);
    setError('');
    try {
      onMe(await api('/auth/login', 'POST', { email: 'asha@demo.twiggy.test', password: 'twiggy-demo-2026' }));
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <main className="auth">
      <section className="pitch">
        <p className="brand">Twiggy Genie</p>
        <h1>Say what you feel like eating.</h1>
        <p className="wish">“Something spicy under ₹300, here in 30 minutes, no peanuts, I’m vegetarian.”</p>
        <p>Genie finds it, checks it against your diet and allergens, and shows you the bill. Nothing is ordered until you say yes.</p>
      </section>
      <form onSubmit={submit} key={mode}>
        <h2>{signup ? 'Create your account' : 'Log in'}</h2>
        {signup && <label>Name<input name="name" required maxLength={60} autoComplete="given-name" /></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={signup ? 8 : 1} autoComplete={signup ? 'new-password' : 'current-password'} />
          {signup && <small>At least 8 characters</small>}
        </label>
        {signup && <ProfileFields cities={meta.cities} />}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{signup ? 'Create account' : 'Log in'}</button>
        <button type="button" className="link" onClick={() => { setMode(signup ? 'login' : 'signup'); setError(''); }}>
          {signup ? 'I already have an account' : 'I need an account'}
        </button>
        <button type="button" className="link" onClick={tryDemo} disabled={busy}>Look around with the demo account</button>
      </form>
    </main>
  );
}
