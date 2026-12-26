import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/anek-latin/wdth.css';
import './style.css';
import { api, type Me, type Meta } from './api.ts';
import { Auth } from './Auth.tsx';
import { Genie } from './Genie.tsx';
import { Group } from './Group.tsx';

function App() {
  const [me, setMe] = useState<Me | null>();
  const [meta, setMeta] = useState<Meta>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api<Meta>('/meta').then(setMeta).catch(() => setFailed(true));
    api<Me>('/me').then(setMe).catch(() => setMe(null));
  }, []);
  if (failed) return <p className="notice">Twiggy is not reachable. Reload the page to try again.</p>;
  if (me === undefined || !meta) return null;
  return me ? <Genie key={me.id} me={me} meta={meta} onMe={setMe} /> : <Auth meta={meta} onMe={setMe} />;
}

const group = /^\/g\/([\w-]+)$/.exec(location.pathname)?.[1];
createRoot(document.getElementById('root')!).render(<StrictMode>{group ? <Group token={group} /> : <App />}</StrictMode>);
