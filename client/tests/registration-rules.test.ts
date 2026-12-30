// client/tests/registration-rules.test.ts
//
// Final21 Faz 18 — kayıt formu "min. 6 karakter" diyordu; sunucu 8'in altını reddediyordu.
// İpucuna uyan kişi (7 karakter) yalnızca "Kayıt bilgileri geçersiz" görüyordu (canlı
// doğrulandı). Kurallar artık tek yerde ve SUNUCU KAYNAĞIYLA karşılaştırılıyor.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  USERNAME_MAX, USERNAME_MIN, passwordStrength, registrationProblem,
} from '../js/core/registration-rules.ts';

const SERVER_AUTH = readFileSync(resolve(__dirname, '../../server/routes/auth.ts'), 'utf8');
const INDEX_HTML = readFileSync(resolve(__dirname, '../index.html'), 'utf8');

describe('registrationProblem — sunucuyla aynı sıra ve sınırlar', () => {
  it.each([
    ['ab', 'uzunparola1', 'username_length'],
    ['a'.repeat(33), 'uzunparola1', 'username_length'],
    ['ayşe', 'uzunparola1', 'username_chars'],
    ['ali veli', 'uzunparola1', 'username_chars'],
    ['ali_veli', 'abc1234', 'PASSWORD_SHORT'],          // formun eski ipucuna UYAN 7 karakter
    ['ali_veli', 'x'.repeat(129), 'PASSWORD_LONG'],
    ['ali_veli', 'abcd1234', 'PASSWORD_COMMON'],
    ['ali_veli', 'Ali_Veli', 'PASSWORD_IS_NAME'],
    ['ali_veli', 'kx7vqm2z', null],                     // tam 8: kabul
    ['abc', 'kapı kolu 27 '.repeat(10).slice(0, 128), null],                     // alt/üst sınırlar dahil
  ])('%s / %s → %s', (u, p, expected) => {
    expect(registrationProblem(u, p)).toBe(expected);
  });
});

describe('passwordStrength — uzunluk ve tekrar', () => {
  it.each([
    ['password1', 'weak'], ['kx7vqm2z', 'fair'], ['kapı kolu ab', 'good'], ['mavi kapı yağmur saat', 'strong'],
    ['ab7ab7ab7ab7ab7ab7', 'fair'], ['ali_veli_ali_veli_9', 'fair'],
  ])('%s → %s', (password, level) => { expect(passwordStrength(password, 'ali_veli')).toBe(level); });
});

describe('istemci kuralları sunucu kaynağından SAPMAZ', () => {
  it('parola kuralları sunucununkiyle harfi harfine aynı dosyadır', () => {
    const rules = (file: string) => readFileSync(resolve(__dirname, file), 'utf8').split('\n').slice(1).join('\n');
    expect(rules('../js/core/password-policy.ts')).toBe(rules('../../server/lib/passwordPolicy.ts'));
    expect(SERVER_AUTH).toContain('passwordProblem(password, username)');
  });

  it('kullanıcı adı sınırları ve karakter kümesi sunucununkiyle aynı', () => {
    expect(SERVER_AUTH).toContain(`username.length < ${USERNAME_MIN} || username.length > ${USERNAME_MAX}`);
    expect(SERVER_AUTH).toContain('/^[a-zA-Z0-9_]+$/.test(username)');
  });
});

describe('kayıt ekranı işaretlemesi', () => {
  const registerForm = INDEX_HTML.slice(INDEX_HTML.indexOf('id="register-form"'), INDEX_HTML.indexOf('<!-- MAIN APP -->'));

  it('ipucu ve yer tutucu çevrilir; sabit "6 characters" metni kalmadı', () => {
    expect(registerForm).toContain('data-i18n="password_hint"');
    expect(registerForm).toContain('data-i18n-placeholder="password_placeholder_min"');
    expect(INDEX_HTML).not.toMatch(/6 characters/i);
  });

  it('her kayıt girdisinin bir <label for> ile ERİŞİLEBİLİR adı var', () => {
    for (const id of ['r-displayname', 'r-username', 'r-email', 'r-password']) {
      expect(registerForm).toContain(`for="${id}"`);
    }
  });

  it('çevrilmiş görünür metni ezen sabit Türkçe aria-label kalmadı', () => {
    const auth = INDEX_HTML.slice(INDEX_HTML.indexOf('id="auth-screen"'), INDEX_HTML.indexOf('<!-- MAIN APP -->'));
    for (const hardcoded of ['aria-label="Giriş yap"', 'aria-label="Hesap oluştur"', 'aria-label="Kullanıcı adı"', 'aria-label="Şifre"', 'aria-label="Passkey ile']) {
      expect(auth).not.toContain(hardcoded);
    }
  });
});
