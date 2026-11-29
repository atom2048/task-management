// Localized message catalog shared by the Worker (assistant replies,
// push notifications) and the client (chat history rendering).
//
// The dictionaries are the same JSON files the client UI uses
// (src/client/locales/*.json); keys for server-generated messages use
// the "srv." prefix. Keeping one catalog guarantees the completeness
// test (tests/i18n.test.ts) covers server messages too.

import en from "../client/locales/en.json";
import ja from "../client/locales/ja.json";
import es from "../client/locales/es.json";
import fr from "../client/locales/fr.json";
import de from "../client/locales/de.json";
import ptBR from "../client/locales/pt-BR.json";
import ko from "../client/locales/ko.json";
import zhHans from "../client/locales/zh-Hans.json";
import zhHant from "../client/locales/zh-Hant.json";
import hi from "../client/locales/hi.json";
import ar from "../client/locales/ar.json";
import id from "../client/locales/id.json";

export const LOCALES = [
  "en",
  "ja",
  "es",
  "fr",
  "de",
  "pt-BR",
  "ko",
  "zh-Hans",
  "zh-Hant",
  "hi",
  "ar",
  "id",
] as const;
export type Locale = (typeof LOCALES)[number];

const DICTS: Record<Locale, Record<string, string>> = {
  en,
  ja,
  es,
  fr,
  de,
  "pt-BR": ptBR,
  ko,
  "zh-Hans": zhHans,
  "zh-Hant": zhHant,
  hi,
  ar,
  id,
};

export function isLocale(v: string): v is Locale {
  return (LOCALES as readonly string[]).includes(v);
}

export function normalizeLocale(v: string | null | undefined): Locale {
  return v && isLocale(v) ? v : "en";
}

/** Render a catalog message in `locale` (English fallback per key). */
export function msg(
  locale: string,
  key: string,
  params: Record<string, string | number> = {},
): string {
  const dict = DICTS[normalizeLocale(locale)];
  let s = dict[key] ?? DICTS.en[key] ?? key;
  for (const [k, v] of Object.entries(params)) {
    s = s.replaceAll(`{${k}}`, String(v));
  }
  return s;
}
