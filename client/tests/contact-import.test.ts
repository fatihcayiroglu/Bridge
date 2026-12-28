// People of this Bridge found in a contacts file (D10-19-03): only Bridge addresses written in it, of this Bridge;
// nobody by phone or e-mail; each request only on its own Send; the file is never sent.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import ContactsPart from '../js/core/friends/ContactsPart.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { setLocale } from '../js/core/i18n/index.ts';
import { csvRows, handlesIn, readContacts, CONTACTS_FILE_MAX_BYTES } from '../js/core/friends/contact-import.ts';

const HOST = 'bridge.example';
const VCF = [
  'BEGIN:VCARD', 'VERSION:4.0', 'FN:Ada Lovelace', 'EMAIL:ada@example.com', 'TEL:+90 555 000 0000', 'URL:https://bridge.example/profile/ada_l', 'END:VCARD',
  'BEGIN:VCARD', 'VERSION:3.0', 'N:Hopper;Grace;;;', 'item1.X-SOCIALPROFILE:@grace@bridge.example', 'IMPP:bridge:ghopper', 'END:VCARD',
  'BEGIN:VCARD', 'FN:Other Server', 'URL:https://other.example/profile/someone', 'NOTE:find me at @someone@other.example', 'END:VCARD',
  'BEGIN:VCARD', 'FN:Only Phone', 'TEL:123', 'END:VCARD',
  'BEGIN:VCARD', 'FN:Me', 'X-BRIDGE:@myself', 'END:VCARD',
  'BEGIN:VCARD', 'FN:Ada again', 'X-BRIDGE:ADA_L', 'IMPP:bridge:bad name', 'IMPP:bridge:x@other.example', 'END:VCARD',
].join('\r\n');

describe('reading a contacts file', () => {
  it('finds only addresses of this Bridge, once each, never the person themselves', () => {
    expect(readContacts('c.vcf', 100, VCF, HOST, 'myself')).toEqual({
      found: [{ name: 'Ada Lovelace', username: 'ada_l' }, { name: 'Grace Hopper', username: 'grace' }, { name: 'Grace Hopper', username: 'ghopper' }],
      without: 2,
    });
  });

  it('reads a CSV with a name, a Bridge column or an address anywhere in the row', () => {
    const csv = '\uFEFFFirst Name,Last Name,E-mail,Bridge,Notes\r\nLin,"Chen, Jr.",lin@example.com,@lin_c,\nSam,Ray,,,"see https://bridge.example/@samr ""ok"""\nNo,One,no@example.com,,\n';
    expect(readContacts('export.csv', 100, csv, HOST)).toEqual({ found: [{ name: 'Lin Chen, Jr.', username: 'lin_c' }, { name: 'Sam Ray', username: 'samr' }], without: 1 });
    expect(readContacts('x.csv', 10, 'Name\nZed https://bridge.example/profile/zed', HOST)).toEqual({ found: [{ name: 'Zed https://bridge.example/profile/zed', username: 'zed' }], without: 0 });
    expect(csvRows('a,"b\nc",d\r\n\r\ne')).toEqual([['a', 'b\nc', 'd'], ['e']]);
  });

  it('refuses what is not a contacts file or is too large', () => {
    expect(readContacts('a.txt', 10, 'hello', HOST)).toEqual({ refused: 'not_contacts' });
    expect(readContacts('a.csv', 10, '', HOST)).toEqual({ refused: 'not_contacts' });
    expect(readContacts('a.vcf', CONTACTS_FILE_MAX_BYTES + 1, VCF, HOST)).toEqual({ refused: 'too_large' });
    expect(readContacts('noext', 10, 'BEGIN:VCARD\nFN:A\nEND:VCARD', HOST)).toEqual({ found: [], without: 1 });
    expect(handlesIn(' https://bridge.example.evil/profile/x @y@bridge.example.evil https://bridge.example/profile/okay_1', HOST)).toEqual(['okay_1']);
  });
});

describe('the contacts part', () => {
  let calls: Array<[string, RequestInit | undefined]>;
  let status: Record<string, number>;
  beforeEach(async () => {
    await setLocale('en');
    calls = []; status = { ada_l: 200, grace: 409, ghopper: 404 };
    (globalThis as { BRIDGE_API?: string }).BRIDGE_API = 'https://bridge.example';
    BridgeRegistry.register('getMe', () => ({ username: 'myself' }));
    BridgeRegistry.register('apiFetch', (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      const who = JSON.parse(String(init?.body)).username as string;
      if (who === 'boom') throw new Error('offline');
      const s = status[who] ?? 500;
      return { ok: s < 300, status: s, json: async () => ({}) } as Response;
    }) as never);
  });
  afterEach(() => { cleanup(); BridgeRegistry.unregister('apiFetch'); BridgeRegistry.unregister('getMe'); delete (globalThis as { BRIDGE_API?: string }).BRIDGE_API; });

  const choose = async (file: File) => {
    const input = document.querySelector<HTMLInputElement>('[data-testid="contacts-file"]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    await fireEvent.change(input);
  };

  it('lists who was found, sends nothing until Send, and says how each request went', async () => {
    const onSent = vi.fn();
    render(ContactsPart, { onSent });
    const click = vi.spyOn(document.querySelector<HTMLInputElement>('[data-testid="contacts-file"]')!, 'click');
    await fireEvent.click(screen.getByRole('button', { name: 'Choose a contacts file (.vcf or .csv)' }));
    expect(click).toHaveBeenCalled();
    await choose(new File([`${VCF}\r\nBEGIN:VCARD\r\nFN:Boom\r\nX-BRIDGE:boom\r\nEND:VCARD\r\nBEGIN:VCARD\r\nFN:Down\r\nX-BRIDGE:down\r\nEND:VCARD`], 'contacts.vcf'));
    expect(await screen.findByText('Contacts with a Bridge address: 5 Contacts without a Bridge address: 2.')).toBeTruthy();
    expect(calls).toEqual([]);
    for (const [name, said, times] of [['Ada Lovelace', 'Request sent.', 1], ['Boom', 'The request could not be sent.', 1], ['Down', 'The request could not be sent.', 2]] as const) {
      await fireEvent.click(screen.getByRole('button', { name: `Send a request to ${name}` }));
      await waitFor(() => expect(screen.getAllByText(said)).toHaveLength(times));
    }
    const graces = screen.getAllByRole('button', { name: 'Send a request to Grace Hopper' });
    await fireEvent.click(graces[0]!); await fireEvent.click(graces[1]!);
    await waitFor(() => expect(screen.getByText('You are already friends, or a request is waiting.')).toBeTruthy());
    await waitFor(() => expect(screen.getByText('There is no such username on this Bridge.')).toBeTruthy());
    expect(calls.map(([url, init]) => [url, JSON.parse(String(init?.body)).username])).toEqual([
      ['https://bridge.example/api/friends/request', 'ada_l'], ['https://bridge.example/api/friends/request', 'boom'], ['https://bridge.example/api/friends/request', 'down'],
      ['https://bridge.example/api/friends/request', 'grace'], ['https://bridge.example/api/friends/request', 'ghopper'],
    ]);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('says when nobody was found, and refuses a file it cannot use', async () => {
    render(ContactsPart);
    await choose(new File(['BEGIN:VCARD\nFN:A\nTEL:1\nEND:VCARD'], 'a.vcf'));
    expect(await screen.findByText('None of the contacts in the file has an address on this Bridge. Contacts without a Bridge address: 1.')).toBeTruthy();
    await choose(new File(['x'], 'a.pdf'));
    expect((await screen.findByRole('alert')).textContent).toBe('This is not a contacts file (.vcf or .csv).');
    await choose(new File(['x'.repeat(CONTACTS_FILE_MAX_BYTES + 1)], 'big.vcf'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('A contacts file can be at most 2 MB.'));
    const broken = new File(['x'], 'a.vcf'); Object.defineProperty(broken, 'text', { value: () => Promise.reject(new Error('gone')) });
    await choose(broken);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The file could not be read.'));
  });
});
