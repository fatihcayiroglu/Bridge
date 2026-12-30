// client/js/core/messages/read-aloud.ts — a message read aloud by the device's own voice (D10-34-11).
//
// The browser's speech synthesis speaks on the device: no text leaves it. A link is read as the site it goes to and a
// code block as "code", so that a long address or a program is not spelled out. One message is read at a time; asking
// for the same one again stops it.
import type { FormatNode } from './message-format.ts';

export const SPOKEN_MAX = 4000;

/** What a message says, as words to be spoken. */
export function spokenText(nodes: FormatNode[], codeWord: string, linkWord: (host: string) => string): string {
  const out: string[] = [];
  const walk = (list: FormatNode[]): void => {
    for (const node of list) {
      switch (node.kind) {
        case 'text': case 'code': out.push(node.text); break;
        case 'codeblock': out.push(` ${codeWord}. `); break;
        case 'link': {
          let host = '';
          try { host = new URL(node.href).host.replace(/^www\./, ''); } catch { /* not an address */ }
          out.push(node.text && node.text !== node.href ? node.text : host ? linkWord(host) : node.text);
          break;
        }
        default: walk(node.children);
      }
    }
  };
  walk(nodes);
  return out.join('').replace(/<a?:[\w-]+:\d+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SPOKEN_MAX);
}

type Speech = Pick<SpeechSynthesis, 'speak' | 'cancel' | 'speaking'>;
const speech = (): Speech | null => (typeof globalThis.speechSynthesis === 'object' && typeof globalThis.SpeechSynthesisUtterance === 'function' ? globalThis.speechSynthesis : null);

export const canReadAloud = (): boolean => speech() !== null;

let reading: string | null = null;

/** Reads `text` aloud in `lang`; reading `id` again, or nothing to read, stops. Says whether it is now reading. */
export function toggleReadAloud(id: string, text: string, lang: string): boolean {
  const voice = speech();
  if (!voice) return false;
  const again = reading === id && voice.speaking;
  voice.cancel();
  reading = null;
  if (again || !text) return false;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = lang;
  utterance.onend = () => { if (reading === id) reading = null; };
  utterance.onerror = utterance.onend;
  reading = id;
  voice.speak(utterance);
  return true;
}

export function stopReadingAloud(): void {
  speech()?.cancel();
  reading = null;
}
