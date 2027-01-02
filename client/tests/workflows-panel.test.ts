// client/tests/workflows-panel.test.ts — the block editor of community workflows (js/core/automation, D10-15).
// The test setup runs in Turkish, the default language, so the texts below are the Turkish ones.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync, tick } from 'svelte';

const apiFetch = vi.fn();
const confirm = vi.hoisted(() => vi.fn(async (_options?: unknown) => true));
vi.mock('../js/core/api-fetch.ts', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

import WorkflowsPanel from '../js/core/automation/WorkflowsPanel.svelte';
import { getAPI } from '../js/core/globals';

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const settle = async () => { for (let i = 0; i < 20; i++) { await Promise.resolve(); await tick(); } flushSync(); };
const all = <T extends Element>(sel: string) => [...document.querySelectorAll(sel)] as T[];
const button = (text: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
const last = (text: string) => [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === text).pop() as HTMLButtonElement;
const click = async (el: Element) => { (el as HTMLElement).click(); await settle(); };
const type = async (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  await settle();
};

const base = `${getAPI()}/api/servers/s1/automation`;
const greeter = { trigger: { type: 'member.joined' }, variables: { who: 'x' }, steps: [{ id: 'a', type: 'action', action: 'send_message', channelId: 'c1', text: 'Hi' }] };
const wf = (over: Record<string, unknown> = {}) => ({ id: 'w1', name: 'Greeter', version: 2, definition: greeter, paused: false, pauseReason: null, failures: 0, nextRunAt: null, updatedAt: 1, ...over });
let routes: Record<string, (init?: RequestInit) => Response>;
let instance: ReturnType<typeof mount> | null = null;

async function start(list: unknown[] = [wf()]) {
  routes = {
    [`GET ${base}/workflows`]: () => answer(200, { workflows: list, limit: 25 }),
    [`GET ${base}/templates`]: () => answer(200, { templates: [{ key: 'welcome', name: 'Welcome new members', definition: greeter }] }),
  };
  apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    return routes[key]?.(init) ?? answer(404, { error: 'NOPE' });
  });
  instance = mount(WorkflowsPanel, { target: document.body, props: { serverId: 's1', channels: [{ _id: 'c1', name: 'general' }, { _id: 'c2', name: 'news' }], roles: [{ _id: 'r1', name: 'Member' }] } });
  await settle();
}
const bodyOf = (method: string, url: string) => {
  const call = apiFetch.mock.calls.filter((c) => c[0] === url && (c[1]?.method ?? 'GET') === method).pop();
  return call ? JSON.parse(call[1].body as string) : null;
};

beforeEach(() => { apiFetch.mockReset(); confirm.mockClear(); });
afterEach(() => { if (instance) void unmount(instance); instance = null; document.body.innerHTML = ''; });

describe('WorkflowsPanel', () => {
  it('lists the workflows with their state, and says why one is paused', async () => {
    await start([wf(), wf({ id: 'w2', name: 'Daily', paused: true, pauseReason: 'FAILURES', definition: { ...greeter, trigger: { type: 'schedule', everyMinutes: 60 } } })]);
    const items = all('.item');
    expect(items[0]!.textContent).toMatch(/Greeter.*Bir üye katılınca.*Açık.*v2/);
    expect(items[1]!.textContent).toMatch(/Daily.*Zamanlamaya göre.*Duraklatıldı.*Art arda beş başarısız/);
    expect(button('Yeni üyeleri karşıla')).toBeTruthy();
  });

  it('a step may answer where it was asked only when a message or a reaction starts the workflow (D10-20-01)', async () => {
    await start([]);
    routes[`GET ${base}/templates`] = () => answer(200, { templates: [] });
    await click(button('+ Yeni iş akışı'));
    const where = () => [...(document.querySelector('.block') as HTMLElement).querySelectorAll('select')[1]!.querySelectorAll('option')].map((o) => o.value);
    expect(where()).not.toContain('here');
    await type(all<HTMLSelectElement>('fieldset select')[0]!, 'message.created');
    expect(where()).toContain('here');
    expect(document.body.textContent).toContain('Mesajın yazıldığı kanal');
  });

  it('names every template in the person’s language, and an unknown one as the server does', async () => {
    routes = {};
    await start([]);
    routes[`GET ${base}/templates`] = () => answer(200, { templates: [] });
    const names = ['welcome', 'keyword-reply', 'command-bot', 'role-on-join', 'daily-reminder', 'react-to-announcements', 'new-one'];
    void unmount(instance!);
    routes[`GET ${base}/templates`] = () => answer(200, { templates: names.map((key) => ({ key, name: `Server ${key}`, definition: greeter })) });
    apiFetch.mockImplementation(async (url: string, init?: RequestInit) => routes[`${init?.method ?? 'GET'} ${url}`]?.(init) ?? answer(200, { workflows: [], limit: 25 }));
    instance = mount(WorkflowsPanel, { target: document.body, props: { serverId: 's1', channels: [], roles: [] } });
    await settle();
    for (const words of ['Yeni üyeleri karşıla', 'Bir soruyu yanıtla', 'Bir komutu yanıtla (bot)', 'Katılınca rol ver', 'Günlük hatırlatma', 'Duyurulara tepki ver', 'Server new-one']) {
      expect(button(words)).toBeTruthy();
    }
  });

  it('makes a new workflow from blocks and sends what the server reads', async () => {
    await start([]);
    expect(document.body.textContent).toMatch(/Henüz iş akışı yok/);
    await click(button('+ Yeni iş akışı'));
    await type(document.querySelector('.editor label input') as HTMLInputElement, 'Keyword');
    await type(all<HTMLSelectElement>('fieldset select')[0]!, 'message.created');
    await click(all<HTMLInputElement>('.events input')[1]!);
    // The blank step is a message; fill its channel and text, then add an if with a step in its then part.
    const block = document.querySelector('.block') as HTMLElement;
    await type(block.querySelectorAll('select')[1] as HTMLSelectElement, 'c1');
    await type(block.querySelector('textarea')!, 'Hi {{member.name}}');
    await click(button('+ Eğer'));
    const cond = all('.block.condition')[0]!;
    await type(cond.querySelectorAll('input')[1] as HTMLInputElement, 'help');
    await click(button('+ Dur', cond.querySelector('.branch') as HTMLElement));
    await click(last('+ Bekle'));
    await click(button('+ Değişken'));
    const varInputs = all<HTMLInputElement>('fieldset .row input');
    await type(varInputs[0]!, 'count');
    await type(varInputs[1]!, '0');
    routes[`POST ${base}/workflows`] = () => answer(201, { workflow: wf({ id: 'w9', name: 'Keyword', version: 1, paused: true }) });
    await click(button('Kaydet'));
    const sent = bodyOf('POST', `${base}/workflows`);
    expect(sent.name).toBe('Keyword');
    expect(sent.definition.trigger).toEqual({ type: 'message.created', channelIds: ['c2'] });
    expect(sent.definition.variables).toEqual({ count: '0' });
    expect(sent.definition.steps.map((s: { type: string }) => s.type)).toEqual(['action', 'condition', 'delay']);
    expect(sent.definition.steps[0]).toMatchObject({ action: 'send_message', channelId: 'c1', text: 'Hi {{member.name}}' });
    expect(sent.definition.steps[1]).toMatchObject({ right: 'help', then: [{ type: 'stop' }], else: [] });
    expect(document.body.textContent).toMatch(/duraklatılmış kalır/);
  });

  it('moves, removes and changes blocks', async () => {
    await start();
    await click(button('Düzenle'));
    await click(button('+ Hatırla'));
    await click(button('+ Bekle'));
    let heads = () => all('.block > .head strong').map((s) => s.textContent);
    expect(heads()).toEqual(['Yap', 'Hatırla', 'Bekle']);
    await click(all('.block')[2]!.querySelector('[aria-label="Yukarı taşı"]')!);
    expect(heads()).toEqual(['Yap', 'Bekle', 'Hatırla']);
    await click(all('.block')[0]!.querySelector('[aria-label="Aşağı taşı"]')!);
    expect(heads()).toEqual(['Bekle', 'Yap', 'Hatırla']);
    await click(all('.block')[2]!.querySelector('[aria-label="Sil"]')!);
    expect(heads()).toEqual(['Bekle', 'Yap']);
    await type(all('.block')[0]!.querySelector('input') as HTMLInputElement, '30');
    const action = all('.block')[1]!;
    for (const [value, field] of [['add_role', 'select'], ['react', 'input'], ['log', 'textarea']] as const) {
      await type(action.querySelector('select') as HTMLSelectElement, value);
      expect(action.querySelector(`.fields ${field}${field === 'select' ? ':nth-of-type(2)' : ''}`)).toBeTruthy();
    }
    // A task in a channel (D10-11-15): the channel and the title of the task, nothing else.
    await type(action.querySelector('select') as HTMLSelectElement, 'add_task');
    expect(action.querySelector('[aria-label="Görevin adı"]')).toBeTruthy();
    expect(action.querySelectorAll('.fields select')).toHaveLength(2);
    expect(action.querySelector('textarea')).toBeNull();
    await type(action.querySelector('select') as HTMLSelectElement, 'log');
    routes[`PUT ${base}/workflows/w1`] = () => answer(200, { workflow: wf({ version: 3 }) });
    await click(button('Kaydet'));
    const sent = bodyOf('PUT', `${base}/workflows/w1`);
    expect(sent.version).toBe(2);
    expect(sent.definition.steps[0]).toEqual(expect.objectContaining({ type: 'delay', ms: 30 * 60_000 }));
    expect(sent.definition.steps[1]).toEqual(expect.objectContaining({ action: 'log' }));
    expect(document.body.textContent).toMatch(/3\. sürüm olarak kaydedildi/);
  });

  it('a condition on a role offers the roles, and an empty test needs no value', async () => {
    await start();
    await click(button('Düzenle'));
    await click(button('+ Eğer'));
    const cond = all('.block.condition')[0]!;
    await type(cond.querySelector('select') as HTMLSelectElement, 'has_role');
    expect([...cond.querySelectorAll('.fields select')[1]!.querySelectorAll('option')].map((o) => o.textContent)).toContain('Member');
    await type(cond.querySelector('select') as HTMLSelectElement, 'is_empty');
    expect(cond.querySelectorAll('.fields > input')).toHaveLength(1);
  });

  it('says what the server refused, in words', async () => {
    await start();
    await click(button('Düzenle'));
    routes[`PUT ${base}/workflows/w1`] = () => answer(409, { error: 'VERSION_CONFLICT' });
    await click(button('Kaydet'));
    expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/biri iş akışını kaydetti/);
    routes[`PUT ${base}/workflows/w1`] = () => answer(400, { error: 'SOMETHING_NEW' });
    await click(button('Kaydet'));
    expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/SOMETHING_NEW/);
    routes[`PUT ${base}/workflows/w1`] = () => { throw new Error('offline'); };
    await click(button('Kaydet'));
    expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/NETWORK/);
  });

  it('tests with a sample and shows each step, then finds an earlier version and brings it back', async () => {
    await start();
    await click(button('Düzenle'));
    routes[`POST ${base}/workflows/w1/run`] = () => answer(200, { run: { id: 'r1', status: 'failed', code: 'NO_PERMISSION', test: true, resumeAt: null,
      log: [{ stepId: 'a', kind: 'action', ok: true, detail: 'send_message', test: true }, { stepId: 'b', kind: 'error', ok: false, detail: 'NO_PERMISSION' }] } });
    const sample = all<HTMLInputElement>('fieldset .row input');
    await type(sample[sample.length - 2]!, 'help me');
    await type(sample[sample.length - 1]!, 'Ada');
    await click(button('Sına'));
    expect(bodyOf('POST', `${base}/workflows/w1/run`)).toEqual({ test: true, sample: { 'message.content': 'help me', 'member.name': 'Ada' } });
    expect(document.querySelector('.runs')!.textContent).toMatch(/a · action · send_message.*b · error · Bu adım için yetkiniz yok.*Başarısız/);
    routes[`GET ${base}/workflows/w1/versions`] = () => answer(200, { versions: [{ version: 2, name: 'Greeter', savedAt: 2 }, { version: 1, name: 'Old', savedAt: 1 }] });
    routes[`POST ${base}/workflows/w1/restore`] = () => answer(200, { workflow: wf({ name: 'Old', version: 3 }) });
    await click(button('Sürümler'));
    expect(all('[aria-label="Sürümler"] li')).toHaveLength(2);
    await click(button('Bu sürümü kullan'));
    expect(bodyOf('POST', `${base}/workflows/w1/restore`)).toEqual({ version: 1 });
    expect((document.querySelector('.editor label input') as HTMLInputElement).value).toBe('Old');
    await click(button('Geri'));
    expect(document.querySelector('.editor')).toBeNull();
  });

  it('pauses, runs by hand, shows the history with cancel, exports and deletes', async () => {
    await start([wf({ definition: { ...greeter, trigger: { type: 'manual' } } })]);
    routes[`POST ${base}/workflows/w1/pause`] = () => answer(200, { workflow: wf({ paused: true }) });
    await click(button('Duraklat'));
    expect(bodyOf('POST', `${base}/workflows/w1/pause`)).toEqual({ paused: true });
    routes[`POST ${base}/workflows/w1/run`] = () => answer(200, { run: { id: 'r1', status: 'failed', code: 'SPAM_LIMIT', log: [], test: false, resumeAt: null } });
    await click(button('Çalıştır'));
    expect(document.querySelector('[role="status"]')!.textContent).toMatch(/Greeter: Başarısız · Bekletildi/);
    routes[`GET ${base}/workflows/w1/runs`] = () => answer(200, { runs: [
      { id: 'r2', status: 'waiting', code: null, log: [{ stepId: 'd', kind: 'delay', ok: true, detail: '60000' }], test: false, startedAt: 1, resumeAt: 9 },
      { id: 'r1', status: 'done', code: null, log: [], test: true, resumeAt: null }] });
    routes[`POST ${base}/workflows/w1/runs/r2/cancel`] = () => answer(200, { ok: true });
    await click(button('Geçmiş'));
    const runs = document.querySelector('.runs')!;
    expect(runs.textContent).toMatch(/Bekliyor.*d:60000/);
    expect(runs.textContent).toMatch(/Bitti · Sına/);
    await click(button('İptal', runs));
    expect(apiFetch.mock.calls.some((c) => c[0] === `${base}/workflows/w1/runs/r2/cancel`)).toBe(true);
    const created = vi.fn(() => 'blob:x');
    const revoked = vi.fn();
    Object.assign(URL, { createObjectURL: created, revokeObjectURL: revoked });
    routes[`GET ${base}/workflows/w1/export`] = () => answer(200, { format: 'bridge.automation/1', name: 'Greeter', definition: greeter });
    await click(button('Dışa aktar'));
    expect(created).toHaveBeenCalled();
    routes[`DELETE ${base}/workflows/w1`] = () => answer(200, { ok: true });
    await click(button('Sil'));
    expect(confirm).toHaveBeenCalled();
    expect(apiFetch.mock.calls.some((c) => c[0] === `${base}/workflows/w1` && c[1]?.method === 'DELETE')).toBe(true);
  });

  it('imports a document, refuses text that is not one, and stops offering new ones at the limit', async () => {
    await start([]);
    const area = document.querySelector('details textarea') as HTMLTextAreaElement;
    await type(area, 'not json');
    await click(button('İçe aktar', document.querySelector('details')!));
    expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/Bridge iş akışı dosyası değil/);
    routes[`POST ${base}/import`] = () => answer(201, { workflow: wf() });
    await type(area, '{"format":"bridge.automation/1"}');
    await click(button('İçe aktar', document.querySelector('details')!));
    expect(bodyOf('POST', `${base}/import`)).toEqual({ format: 'bridge.automation/1' });
    if (instance) void unmount(instance);
    document.body.innerHTML = '';
    apiFetch.mockReset();
    apiFetch.mockImplementation(async (url: string) => (url.endsWith('/workflows') ? answer(200, { workflows: [wf()], limit: 1 }) : answer(200, { templates: [] })));
    instance = mount(WorkflowsPanel, { target: document.body, props: { serverId: 's1', channels: [], roles: [] } });
    await settle();
    expect(button('+ Yeni iş akışı')).toBeUndefined();
    expect(document.body.textContent).toMatch(/olabilecek en çok iş akışına sahip/);
  });

  it('a schedule is every few minutes or once a day, not both; a reaction may name its emoji', async () => {
    await start();
    await click(button('Düzenle'));
    const when = all<HTMLSelectElement>('fieldset select')[0]!;
    await type(when, 'schedule');
    const [every, daily] = all<HTMLInputElement>('fieldset .row input');
    await type(daily!, '08:15');
    await type(every!, '30');
    routes[`PUT ${base}/workflows/w1`] = () => answer(200, { workflow: wf({ version: 3 }) });
    await click(button('Kaydet'));
    expect(bodyOf('PUT', `${base}/workflows/w1`).definition.trigger).toEqual({ type: 'schedule', everyMinutes: 30 });
    await type(when, 'reaction.added');
    await type(document.querySelector('fieldset input[placeholder]') as HTMLInputElement, '🎉');
    await click(button('Kaydet'));
    expect(bodyOf('PUT', `${base}/workflows/w1`).definition.trigger).toEqual({ type: 'reaction.added', emoji: '🎉' });
  });

  it('has its own words for each refusal the server can give', async () => {
    await start([wf({ paused: true, pauseReason: 'BY_PERSON' }), wf({ id: 'w2', name: 'Two', definition: { ...greeter, trigger: { type: 'reaction.added' } } })]);
    expect(all('.item')[0]!.textContent).not.toMatch(/·\s*·/);
    expect(all('.item')[1]!.textContent).toMatch(/Bir tepki eklenince/);
    await click(button('Düzenle'));
    const words: Record<string, RegExp> = {
      NO_PERMISSION: /yetkiniz yok/, CHANNEL_NOT_FOUND: /kanalını seçin/, CHANNEL_INVALID: /kanalını seçin/, ROLE_NOT_FOUND: /rolünü seçin/,
      ROLE_INVALID: /rolünü seçin/, ROLE_ABOVE_YOU: /sizinkinden üstte/, ROLE_ABOVE_AUTHOR: /sizinkinden üstte/, MEMBER_ABOVE_AUTHOR: /üye sizden üstte/,
      TOO_MANY_WORKFLOWS: /en çok iş akışına/, SPAM_LIMIT: /Bekletildi/, DUPLICATE_TEXT: /Bekletildi/, RATE_LIMITED: /Bekletildi/,
      TEXT_INVALID: /metnini yazın/, TEXT_EMPTY: /metnini yazın/, CONTENT_REFUSED: /topluluk kurallarınca/, AUTHOR_LOST_RIGHTS: /artık topluluğu/,
      FORMAT_INVALID: /iş akışı dosyası değil/, SCHEDULE_INVALID: /15 dakikada/, FAILURES: /beş başarısız/,
    };
    for (const [code, expected] of Object.entries(words)) {
      routes[`PUT ${base}/workflows/w1`] = () => answer(400, { error: code });
      await click(button('Kaydet'));
      expect(document.querySelector('[role="alert"]')!.textContent).toMatch(expected);
    }
    routes[`PUT ${base}/workflows/w1`] = () => answer(400, {});
    await click(button('Kaydet'));
    expect(document.querySelector('[role="alert"]')!.textContent).toMatch(/\?/);
  });

  it('names each state of a run', async () => {
    await start([wf({ definition: { ...greeter, trigger: { type: 'manual' } } })]);
    routes[`GET ${base}/workflows/w1/runs`] = () => answer(200, { runs: [
      { id: 'a', status: 'running', code: null, log: [], test: false, resumeAt: null },
      { id: 'b', status: 'cancelled', code: null, log: [], test: false, resumeAt: null },
      { id: 'c', status: 'failed', code: 'AUTHOR_LOST_RIGHTS', log: [], test: false, resumeAt: null }] });
    await click(button('Geçmiş'));
    expect(document.querySelector('.runs')!.textContent).toMatch(/Çalışıyor.*İptal edildi.*Başarısız · Bu iş akışını yapan kişi/s);
    routes[`GET ${base}/workflows/w1/runs`] = () => answer(500, {});
    await click(button('Geçmiş'));
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    routes[`POST ${base}/workflows/w1/run`] = () => answer(200, { run: { id: 'r', status: 'done', code: null, log: [], test: false, resumeAt: null } });
    await click(button('Çalıştır'));
    expect(document.querySelector('[role="status"]')!.textContent).toBe('Greeter: Bitti');
  });

  it('refusals of loading, deleting, exporting and importing leave things as they were', async () => {
    routes = {};
    apiFetch.mockImplementation(async () => answer(500, {}));
    instance = mount(WorkflowsPanel, { target: document.body, props: { serverId: 's1', channels: [], roles: [] } });
    await settle();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    if (instance) void unmount(instance);
    document.body.innerHTML = '';
    await start([wf()]);
    confirm.mockResolvedValueOnce(false);
    await click(button('Sil'));
    expect(apiFetch.mock.calls.some((c) => c[1]?.method === 'DELETE')).toBe(false);
    await click(button('Dışa aktar'));
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    routes[`POST ${base}/workflows/w1/pause`] = () => answer(500, {});
    await click(button('Duraklat'));
    expect(all('.item')[0]!.textContent).toMatch(/Açık/);
    await click(button('Düzenle'));
    routes[`POST ${base}/workflows/w1/run`] = () => answer(409, { error: 'RATE_LIMITED' });
    await click(button('Sına'));
    expect(document.querySelector('.runs')).toBeNull();
    routes[`GET ${base}/workflows/w1/versions`] = () => answer(500, {});
    await click(button('Sürümler'));
    expect(document.querySelector('[aria-label="Sürümler"]')).toBeNull();
    routes[`GET ${base}/workflows/w1/versions`] = () => answer(200, { versions: [{ version: 1, name: 'Old', savedAt: 1 }] });
    routes[`POST ${base}/workflows/w1/restore`] = () => answer(404, { error: 'VERSION_NOT_FOUND' });
    await click(button('Sürümler'));
    await click(button('Bu sürümü kullan'));
    expect((document.querySelector('.editor label input') as HTMLInputElement).value).toBe('Greeter');
    await click(button('+ Değişken'));
    await click(all('fieldset .row button.danger')[0]!);
    expect(all('fieldset .row input[maxlength="24"]')).toHaveLength(1);
  });

  it('undoes and redoes the changes of the editor, a word typed as one step, and saves what is shown (D10-20-09)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await start();
      await click(button('Düzenle'));
      const undo = () => button('Geri al');
      const redo = () => button('Yinele');
      expect(undo().disabled && redo().disabled).toBe(true);
      const name = document.querySelector('.editor input[maxlength="80"]') as HTMLInputElement;
      // Typed letter by letter, close together: one step.
      for (const word of ['G', 'Gr', 'Gre', 'Greet']) { await type(name, word); vi.advanceTimersByTime(100); }
      vi.advanceTimersByTime(2_000);
      await click(button('+ Bekle'));
      expect(all('.block')).toHaveLength(2);
      expect(undo().disabled).toBe(false);
      await click(undo());
      expect(all('.block')).toHaveLength(1);
      expect(name.value).toBe('Greet');
      await click(undo());
      expect(name.value).toBe('Greeter');
      expect(undo().disabled).toBe(true);
      await click(redo());
      expect(name.value).toBe('Greet');
      // Ctrl+Y outside a field goes ahead, Ctrl+Z back.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true }));
      await settle();
      expect(all('.block')).toHaveLength(2);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true }));
      await settle();
      expect(all('.block')).toHaveLength(1);
      // In a field its own undo is the field's; with Alt, or without Ctrl or Cmd, nothing is undone.
      name.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, altKey: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z' }));
      await settle();
      expect(name.value).toBe('Greet');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', metaKey: true }));
      await settle();
      expect(all('.block')).toHaveLength(2);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', metaKey: true }));
      await settle();
      expect(all('.block')).toHaveLength(1);
      // A change after going back ends what could be redone.
      vi.advanceTimersByTime(2_000);
      await type(name, 'Welcomer');
      expect(redo().disabled).toBe(true);
      routes[`PUT ${base}/workflows/w1`] = () => answer(200, { workflow: wf({ name: 'Welcomer', version: 3 }) });
      await click(button('Kaydet'));
      const sent = bodyOf('PUT', `${base}/workflows/w1`);
      expect(sent.name).toBe('Welcomer');
      expect(sent.definition.steps).toHaveLength(1);
      // Another workflow opened begins with nothing to undo.
      await click(button('Geri'));
      await click(button('Düzenle'));
      expect(button('Geri al').disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
