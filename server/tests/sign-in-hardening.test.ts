// Directive 22 §7: what somebody who guesses can learn and how often they may try.
process.env.LOGIN_ACCOUNT_MAX_FAILURES = '3';
import * as bcrypt from '../lib/passwordHash';
import bcryptjs from 'bcryptjs';
import { passwordProblem } from '../lib/passwordPolicy';
import { isNameUnderAttack, tryCodeOf, tryPasswordOf } from '../lib/loginGuard';
import { mailWords } from '../lib/mailTexts';
import { SERVER_LOCALES } from '../lib/serverLocales';

describe('the hash compared for nobody', () => {
  it('is a real one of the same cost, so it takes as long as any other', async () => {
    expect(bcryptjs.getRounds(bcrypt.NOBODYS_HASH)).toBe(12);
    const time = async (stored: string) => { const from = performance.now(); expect(await bcrypt.compare('some-guess', stored)).toBe(false); return performance.now() - from; };
    const someones = await bcrypt.hash('kx7vqm2z', 12);
    const [nobody, somebody] = [await time(bcrypt.NOBODYS_HASH), await time(someones)];
    expect(nobody).toBeGreaterThan(somebody / 3);
    expect(nobody).toBeLessThan(somebody * 3);
  });
});

describe('long passwords', () => {
  const long = 'doğru at pil zımba '.repeat(5);

  it('count to their end, though bcrypt reads 72 bytes', async () => {
    const stored = await bcrypt.hash(long, 4);
    expect(await bcrypt.compare(long, stored)).toBe(true);
    expect(await bcrypt.compare(`${long.slice(0, -1)}x`, stored)).toBe(false);
  });

  it('still open accounts whose hash was made before', async () => {
    expect(await bcrypt.compare(long, await bcryptjs.hash(long, 4))).toBe(true);
  });
});

describe('passwordProblem', () => {
  it.each([
    ['1234567', 'PASSWORD_SHORT'], ['x'.repeat(129), 'PASSWORD_LONG'],
    ['password', 'PASSWORD_COMMON'], ['P@ssw0rd123!', 'PASSWORD_COMMON'], ['12345678', 'PASSWORD_COMMON'], ['87654321', 'PASSWORD_COMMON'],
    ['aaaaaaaa', 'PASSWORD_COMMON'], ['qwertyuiop', 'PASSWORD_COMMON'], ['abcabcabc', 'PASSWORD_COMMON'], ['Galatasaray1905', 'PASSWORD_COMMON'],
    ['şifre1234', 'PASSWORD_COMMON'], ['Ayse_Yilmaz', 'PASSWORD_IS_NAME'],
  ])('refuses %s', (password, problem) => expect(passwordProblem(password, 'ayse_yilmaz')).toBe(problem));

  it.each(['kx7vqm2z', 'mavi kapı yağmur', 'password manager wins', 'только хорошие слова', '正しい馬の電池です', 'ayse_yilmaz_2'])(
    'asks for no digit, sign or capital: %s', (password) => expect(passwordProblem(password, 'ayse_yilmaz')).toBeNull());
});

describe('guessing at one name from many addresses', () => {
  it('is noticed, for a name whatever its case, and for no other', async () => {
    for (let i = 0; i < 2; i += 1) expect(await tryPasswordOf('Target')).toMatchObject({ over: false, last: false });
    expect(await isNameUnderAttack('target')).toBe(false);
    expect(await tryPasswordOf('target ')).toMatchObject({ over: false, last: true });
    expect(await isNameUnderAttack('TARGET')).toBe(true);
    const fourth = await tryPasswordOf('target');
    expect(fourth).toMatchObject({ over: true, last: false });
    expect(await fourth.secondsLeft()).toBeGreaterThan(890);
    expect(await fourth.secondsLeft()).toBeLessThanOrEqual(900);
    expect(await isNameUnderAttack('somebody_else')).toBe(false);
  });

  it('counts tries sent at the same moment before any of them is answered', async () => {
    const all = await Promise.all(Array.from({ length: 200 }, () => tryPasswordOf('at_once')));
    expect(all.filter((one) => !one.over)).toHaveLength(3);
    expect(all.filter((one) => one.last)).toHaveLength(1);
  });

  it('gives back only the right one, so that the owner signing in does not cover up the guessing', async () => {
    for (let i = 0; i < 2; i += 1) await tryPasswordOf('owner');
    await (await tryPasswordOf('owner')).right();
    expect(await isNameUnderAttack('owner')).toBe(false);
    expect((await tryPasswordOf('owner')).last).toBe(true);
  });

  it('counts codes of the second factor apart, per account', async () => {
    for (let i = 0; i < 10; i += 1) expect((await tryCodeOf('u1')).over).toBe(false);
    expect((await tryCodeOf('u1')).over).toBe(true);
    expect((await tryCodeOf('u2')).over).toBe(false);
    expect(await isNameUnderAttack('u1')).toBe(false);
  });
});

describe('mails', () => {
  it.each(SERVER_LOCALES)('are written in %s, every one with all its parts', (locale) => {
    const words = mailWords(locale);
    expect(words.hello).toContain('{name}');
    for (const mail of Object.values(words.mails)) expect(mail.map((part) => part.length > 2)).toEqual([true, true, true, true]);
    if (locale !== 'en') expect(words.mails.reset[0]).not.toBe(mailWords('en').mails.reset[0]);
  });
});
