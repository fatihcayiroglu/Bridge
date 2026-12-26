// A key that exists in every language can still hold the English sentence. Names, codes and single words may be the same.
import { expect, it } from 'vitest';
import tr from '../js/core/i18n/tr.ts';
import en from '../js/core/i18n/en.ts';
import es from '../js/core/i18n/es.ts';
import ru from '../js/core/i18n/ru.ts';
import ja from '../js/core/i18n/ja.ts';
import ko from '../js/core/i18n/ko.ts';
import zh from '../js/core/i18n/zh.ts';
import pt from '../js/core/i18n/pt.ts';
import de from '../js/core/i18n/de.ts';
import fr from '../js/core/i18n/fr.ts';

const words = (text: string) => text.replace(/\{\w+\}|https?:\S+/g, '').match(/\p{L}{3,}/gu)?.length ?? 0;

it.each(Object.entries({ tr, es, ru, ja, ko, zh, pt, de, fr }))('%s has no sentence that is still the English one', (_language, table) => {
  const english = en as Record<string, string>;
  expect(Object.entries(table as Record<string, string>).filter(([key, text]) => text === english[key] && words(text) >= 3)).toEqual([]);
});
