// client/js/core/registration-rules.ts
//
// Kayıt formunun kuralları — SUNUCUNUN kurallarının aynası (server/routes/auth.ts `/register`).
//
// Final21 Faz 18: form "min. 6 karakter" diyordu, sunucu 8'in altını reddediyordu. İpucuna
// uyan kişi "Kayıt bilgileri geçersiz" gibi genel bir hata alıyor ve NEDENİNİ öğrenemiyordu.
// Kurallar burada TEK yerde durur; `tests/registration-rules.test.ts` bu değerleri sunucu
// kaynağıyla karşılaştırır, biri değişip diğeri kalırsa test düşer.
//
// Bu bir GÜVENLİK sınırı değildir — sunucu yine doğrular. Amaç, kişiye neyin yanlış
// olduğunu istek atmadan ve kendi dilinde söylemektir.

import { t } from './i18n/index.ts';
import { PASSWORD_MIN, passwordProblem, type PasswordProblem } from './password-policy.ts';

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 32;
const USERNAME_CHARS = /^[a-zA-Z0-9_]+$/;

export type RegistrationProblem =
  | 'username_length'
  | 'username_chars'
  | PasswordProblem;

/** İlk ihlal edilen kural, ya da hepsi uygunsa `null`. Sıra sunucununkiyle aynıdır. */
export function registrationProblem(username: string, password: string): RegistrationProblem | null {
  if (username.length < USERNAME_MIN || username.length > USERNAME_MAX) return 'username_length';
  if (!USERNAME_CHARS.test(username)) return 'username_chars';
  return passwordProblem(password, username);
}

/** The last one the server found in a list of leaked passwords: however long it is, it is worth nothing. */
let leaked = '';
export function noteLeaked(password: string): void { leaked = password; }

export type PasswordStrength = 'weak' | 'fair' | 'good' | 'strong';

/** A hint, not a gate: how long it is and how much of it repeats. What may not be used at all is `passwordProblem`. */
export function passwordStrength(password: string, username = ''): PasswordStrength {
  if (passwordProblem(password, username) || password === leaked) return 'weak';
  const name = username.trim().toLowerCase();
  const own = name.length >= 3 ? password.toLowerCase().split(name).join('') : password;
  const signs = new Set(own).size;
  const worth = Math.min(own.length, signs * 1.6);
  return worth >= 15 ? 'strong' : worth >= 11 ? 'good' : 'fair';
}

/** What would make it better, or why it cannot be used at all. Empty when it is good as it is. */
export function passwordAdvice(password: string, username = ''): string {
  switch (passwordProblem(password, username)) {
    case 'PASSWORD_SHORT': return t('auth_strength_missing', undefined, { count: PASSWORD_MIN - password.length });
    case 'PASSWORD_LONG': return t('auth_err_password_long');
    case 'PASSWORD_COMMON': return t('auth_err_password_common');
    case 'PASSWORD_IS_NAME': return t('auth_err_password_is_name');
    default: if (password === leaked) return t('auth_err_password_leaked');
      return passwordStrength(password, username) === 'fair' ? t('auth_strength_tip') : '';
  }
}

function strengthName(level: PasswordStrength): string {
  switch (level) {
    case 'weak': return t('auth_strength_weak');
    case 'fair': return t('auth_strength_fair');
    case 'good': return t('auth_strength_good');
    case 'strong': return t('auth_strength_strong');
  }
}

/** The line under a new password: how good it is and what to do about it. */
export function strengthText(password: string, username = ''): string {
  if (!password) return t('auth_strength_tip');
  const level = t('auth_strength', undefined, { level: strengthName(passwordStrength(password, username)) });
  const advice = passwordAdvice(password, username);
  return advice ? `${level}. ${advice}` : level;
}
