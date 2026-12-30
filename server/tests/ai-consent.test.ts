// A person's yes to exactly what goes to an AI service (lib/aiConsent.ts, D10-13-05, D10-13-07).
import { AI_CONSENT_REQUIRED, consentCovers, consentNeeded, consentOf, previewOf, sendDigest, sentText, type AiSend } from '../lib/aiConsent';

const SEND: AiSend = {
  purpose: 'summary', provider: 'groq', instruction: 'Summarise.',
  parts: [{ label: 'messages', text: 'ana: hello\nben: plans for friday' }, { label: 'question', text: 'What was decided?' }],
};

describe('the digest of what is sent', () => {
  it('is 32 hex characters and the same for the same request', () => {
    expect(sendDigest(SEND)).toMatch(/^[0-9a-f]{32}$/);
    expect(sendDigest({ ...SEND, parts: SEND.parts.map((p) => ({ ...p })) })).toBe(sendDigest(SEND));
  });

  it('changes with the service, the purpose, the instruction, any part, a label or the order of the parts', () => {
    const base = sendDigest(SEND);
    const changed: AiSend[] = [
      { ...SEND, provider: 'personal' },
      { ...SEND, purpose: 'question' },
      { ...SEND, instruction: 'Summarise briefly.' },
      { ...SEND, parts: [SEND.parts[0]!, { label: 'question', text: 'What was decided? ' }] },
      { ...SEND, parts: [{ ...SEND.parts[0]!, label: 'pages' }, SEND.parts[1]!] },
      { ...SEND, parts: [SEND.parts[1]!, SEND.parts[0]!] },
      { ...SEND, parts: [SEND.parts[0]!] },
    ];
    for (const other of changed) expect(sendDigest(other)).not.toBe(base);
  });

  it('cannot be matched by moving text between parts', () => {
    const a: AiSend = { ...SEND, parts: [{ label: 'text', text: 'ab' }, { label: 'text', text: 'c' }] };
    const b: AiSend = { ...SEND, parts: [{ label: 'text', text: 'a' }, { label: 'text', text: 'bc' }] };
    expect(sendDigest(a)).not.toBe(sendDigest(b));
  });
});

describe('the preview and the yes', () => {
  it('shows every part as it is sent, how much leaves and the digest, but not the instruction', () => {
    const preview = previewOf(SEND);
    expect(preview).toEqual({ purpose: 'summary', provider: 'groq', parts: SEND.parts, chars: SEND.parts[0]!.text.length + SEND.parts[1]!.text.length, digest: sendDigest(SEND) });
    expect(JSON.stringify(preview)).not.toContain('Summarise.');
    expect(sentText(SEND)).toBe(`${SEND.parts[0]!.text}\n\n${SEND.parts[1]!.text}`);
  });

  it('takes only a well-formed digest, and covers only the request it was made for', () => {
    expect(consentOf(sendDigest(SEND))).toBe(sendDigest(SEND));
    for (const bad of [undefined, null, '', 'yes', true, 1, 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), ['a'.repeat(32)]]) expect(consentOf(bad)).toBeNull();
    expect(consentCovers(sendDigest(SEND), SEND)).toBe(true);
    expect(consentCovers(sendDigest(SEND), { ...SEND, parts: [SEND.parts[0]!] })).toBe(false);
    expect(consentCovers('0'.repeat(32), SEND)).toBe(false);
    expect(consentCovers(undefined, SEND)).toBe(false);
  });

  it('a request that needs a yes says so and carries the preview', () => {
    expect(consentNeeded(SEND)).toEqual({ error: expect.any(String), code: AI_CONSENT_REQUIRED, preview: previewOf(SEND) });
  });
});
