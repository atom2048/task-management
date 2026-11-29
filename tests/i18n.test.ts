import { describe, expect, it } from "vitest";
import en from "../src/client/locales/en.json";
import ja from "../src/client/locales/ja.json";
import es from "../src/client/locales/es.json";
import fr from "../src/client/locales/fr.json";
import de from "../src/client/locales/de.json";
import ptBR from "../src/client/locales/pt-BR.json";
import ko from "../src/client/locales/ko.json";
import zhHans from "../src/client/locales/zh-Hans.json";
import zhHant from "../src/client/locales/zh-Hant.json";
import hi from "../src/client/locales/hi.json";
import ar from "../src/client/locales/ar.json";
import id from "../src/client/locales/id.json";
import { LOCALES, detectLocale } from "../src/client/i18n";

const DICTS: Record<string, Record<string, string>> = {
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

const enKeys = Object.keys(en).sort();

describe("i18n dictionaries", () => {
  it("covers exactly the 12 supported locales", () => {
    expect(Object.keys(DICTS).sort()).toEqual([...LOCALES].sort());
    expect(LOCALES).toHaveLength(12);
  });

  it.each(Object.entries(DICTS))("%s has every canonical key and no extras", (_loc, dict) => {
    expect(Object.keys(dict).sort()).toEqual(enKeys);
  });

  it.each(Object.entries(DICTS))("%s has no empty values", (_loc, dict) => {
    for (const v of Object.values(dict)) expect(v.trim().length).toBeGreaterThan(0);
  });

  it.each(Object.entries(DICTS))("%s preserves placeholders", (_loc, dict) => {
    const placeholders = (s: string) => (s.match(/\{[a-z]+\}/g) ?? []).sort();
    for (const k of enKeys) {
      expect(placeholders(dict[k] as string)).toEqual(
        placeholders((en as Record<string, string>)[k] as string),
      );
    }
  });
});

describe("detectLocale", () => {
  it("maps browser tags to supported locales", () => {
    expect(detectLocale("en-US")).toBe("en");
    expect(detectLocale("ja-JP")).toBe("ja");
    expect(detectLocale("zh-CN")).toBe("zh-Hans");
    expect(detectLocale("zh-TW")).toBe("zh-Hant");
    expect(detectLocale("zh-HK")).toBe("zh-Hant");
    expect(detectLocale("pt-PT")).toBe("pt-BR");
    expect(detectLocale("ko-KR")).toBe("ko");
    expect(detectLocale("ar-EG")).toBe("ar");
    expect(detectLocale("xx-YY")).toBe("en");
    expect(detectLocale(null)).toBe("en");
  });
});
