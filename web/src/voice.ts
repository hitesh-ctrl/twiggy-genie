import { useRef, useState } from 'react';

const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
export const canListen = Boolean(Recognition);
export const canSpeak = 'speechSynthesis' in window;

export function useListening(onText: (text: string, final: boolean) => void) {
  const [listening, setListening] = useState(false);
  const current = useRef<any>(null);
  function toggle() {
    if (listening) return current.current?.stop();
    const r = new Recognition();
    r.lang = 'en-IN'; // Also follows Hinglish well.
    r.interimResults = true;
    r.onresult = (e: any) => {
      const results = [...e.results];
      onText(results.map((x) => x[0].transcript).join(''), results.every((x) => x.isFinal));
    };
    r.onend = r.onerror = () => setListening(false);
    current.current = r;
    r.start();
    setListening(true);
  }
  return { listening, toggle };
}

export function speak(text: string) {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text.replace(/₹\s?(\d+)/g, '$1 rupees'));
  u.lang = 'en-IN';
  speechSynthesis.speak(u);
}
