// Client i18n: 12 locales (same set as Yunedia Tools' releasedLocales).
// English is the canonical dictionary; every other locale must define the
// exact same keys — enforced by tests/i18n.test.ts.

import en from "./locales/en.json";
import ja from "./locales/ja.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import de from "./locales/de.json";
import ptBR from "./locales/pt-BR.json";
import ko from "./locales/ko.json";
import zhHans from "./locales/zh-Hans.json";
import zhHant from "./locales/zh-Hant.json";
import hi from "./locales/hi.json";
import ar from "./locales/ar.json";
import id from "./locales/id.json";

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

export const LOCALE_NAMES: Record<Locale, string> = {
  en: "English",
  ja: "日本語",
  es: "Español",
  fr: "Français",
  de: "Deutsch",
  "pt-BR": "Português (Brasil)",
  ko: "한국어",
  "zh-Hans": "简体中文",
  "zh-Hant": "繁體中文",
  hi: "हिन्दी",
  ar: "العربية",
  id: "Bahasa Indonesia",
};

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

export const RTL_LOCALES: ReadonlySet<Locale> = new Set(["ar"]);

export function isLocale(v: string): v is Locale {
  return (LOCALES as readonly string[]).includes(v);
}

/** Map a BCP-47 tag (e.g. navigator.language) to a supported locale. */
export function detectLocale(tag: string | null | undefined): Locale {
  if (!tag) return "en";
  const t = tag.trim();
  if (isLocale(t)) return t;
  const lower = t.toLowerCase();
  if (lower.startsWith("zh")) {
    return /tw|hk|mo|hant/.test(lower) ? "zh-Hant" : "zh-Hans";
  }
  if (lower.startsWith("pt")) return "pt-BR";
  const primary = lower.split("-")[0] ?? "";
  return isLocale(primary) ? primary : "en";
}

let current: Locale = "en";

export function getLocale(): Locale {
  return current;
}

export function setLocale(locale: Locale): void {
  current = locale;
  document.documentElement.lang = locale;
  document.documentElement.dir = RTL_LOCALES.has(locale) ? "rtl" : "ltr";
  try {
    localStorage.setItem("tm.locale", locale);
  } catch {
    /* storage unavailable */
  }
}

export function initLocale(): Locale {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("tm.locale");
  } catch {
    /* ignore */
  }
  const locale = saved && isLocale(saved) ? saved : detectLocale(navigator.language);
  setLocale(locale);
  return locale;
}

export function t(key: string, params: Record<string, string | number> = {}): string {
  const dict = DICTS[current];
  let s = dict[key] ?? DICTS.en[key] ?? key;
  for (const [k, v] of Object.entries(params)) {
    s = s.replaceAll(`{${k}}`, String(v));
  }
  return s;
}

/** Apply translations to elements carrying data-i18n / data-i18n-ph. */
export function applyI18n(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (key) el.textContent = t(key);
  });
  root.querySelectorAll<HTMLInputElement>("[data-i18n-ph]").forEach((el) => {
    const key = el.getAttribute("data-i18n-ph");
    if (key) el.placeholder = t(key);
  });
}
