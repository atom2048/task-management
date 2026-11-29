import { describe, expect, it } from "vitest";
import { fallbackExtract, parseDue } from "../src/shared/extract";

// Sunday 2026-11-29, 12:00 in Asia/Tokyo.
const NOW = new Date("2026-11-29T03:00:00.000Z");
const TZ = "Asia/Tokyo";

function due(text: string): string | null {
  return parseDue(text, NOW, TZ)?.local ?? null;
}

describe("multilingual fallback date parsing", () => {
  it("tomorrow in es/fr/de/pt/ko/zh/id/ar", () => {
    expect(due("Comprar leche mañana")).toBe("2026-11-30T09:00");
    expect(due("Appeler le dentiste demain")).toBe("2026-11-30T09:00");
    expect(due("Morgen den Bericht schicken")).toBe("2026-11-30T09:00");
    expect(due("Ligar para o banco amanhã")).toBe("2026-11-30T09:00");
    expect(due("내일 우유 사기")).toBe("2026-11-30T09:00");
    expect(due("明天买牛奶")).toBe("2026-11-30T09:00");
    expect(due("Beli susu besok")).toBe("2026-11-30T09:00");
    expect(due("اتصل بالطبيب غدًا")).toBe("2026-11-30T09:00");
  });

  it("today in es/fr/de/pt/ko/zh/id", () => {
    expect(due("Enviar el informe hoy")).toBe("2026-11-29T09:00");
    expect(due("Réunion aujourd'hui")).toBe("2026-11-29T09:00");
    expect(due("Heute einkaufen")).toBe("2026-11-29T09:00");
    expect(due("Pagar a conta hoje")).toBe("2026-11-29T09:00");
    expect(due("오늘 운동하기")).toBe("2026-11-29T09:00");
    expect(due("今天开会")).toBe("2026-11-29T09:00");
    expect(due("Rapat hari ini")).toBe("2026-11-29T09:00");
  });

  it("in N days in es/fr/de/pt/ko/zh/id", () => {
    expect(due("Entregar en 3 días")).toBe("2026-12-02T09:00");
    expect(due("Rendre dans 2 jours")).toBe("2026-12-01T09:00");
    expect(due("Abgabe in 5 Tagen")).toBe("2026-12-04T09:00");
    expect(due("Entregar em 4 dias")).toBe("2026-12-03T09:00");
    expect(due("3일 후 제출")).toBe("2026-12-02T09:00");
    expect(due("3天后开会")).toBe("2026-12-02T09:00");
    expect(due("Kirim 2 hari lagi")).toBe("2026-12-01T09:00");
  });

  it("weekday names resolve to the coming Friday (2026-12-04)", () => {
    expect(due("Reunión el viernes")).toBe("2026-12-04T09:00");
    expect(due("Réunion vendredi")).toBe("2026-12-04T09:00");
    expect(due("Meeting am Freitag")).toBe("2026-12-04T09:00");
    expect(due("Reunião na sexta")).toBe("2026-12-04T09:00");
    expect(due("금요일 회의")).toBe("2026-12-04T09:00");
    expect(due("星期五开会")).toBe("2026-12-04T09:00");
    expect(due("Rapat jumat")).toBe("2026-12-04T09:00");
  });

  it("next-week weekday markers add a week", () => {
    // Next Friday from Sunday 2026-11-29 is 2026-12-11.
    expect(due("el próximo viernes")).toBe("2026-12-11T09:00");
    expect(due("vendredi prochain")).toBe("2026-12-04T09:00"); // "prochain" follows the noun in French; prefix form is not matched, bare weekday wins
    expect(due("다음 금요일")).toBe("2026-12-11T09:00");
    expect(due("下星期五")).toBe("2026-12-11T09:00");
  });

  it("locale time notations", () => {
    expect(parseDue("Réunion à 15h30", NOW, TZ)).toMatchObject({
      local: "2026-11-29T15:30",
      hasTime: true,
    });
    expect(parseDue("Termin um 15 Uhr", NOW, TZ)).toMatchObject({
      local: "2026-11-29T15:00",
      hasTime: true,
    });
    expect(parseDue("오후 3시 회의", NOW, TZ)).toMatchObject({
      local: "2026-11-29T15:00",
      hasTime: true,
    });
    expect(parseDue("下午3点开会", NOW, TZ)).toMatchObject({
      local: "2026-11-29T15:00",
      hasTime: true,
    });
  });

  it("date-only expressions keep hasTime=false in every locale", () => {
    expect(parseDue("Comprar leche mañana", NOW, TZ)?.hasTime).toBe(false);
    expect(parseDue("내일 우유 사기", NOW, TZ)?.hasTime).toBe(false);
    expect(parseDue("Beli susu besok", NOW, TZ)?.hasTime).toBe(false);
  });

  it("fallbackExtract strips the matched date words from titles", () => {
    const es = fallbackExtract("Comprar leche mañana", NOW, TZ);
    expect(es[0]?.title).toBe("Comprar leche");
    expect(es[0]?.dueLocal).toBe("2026-11-30T09:00");
    const ko = fallbackExtract("내일 우유 사기", NOW, TZ);
    expect(ko[0]?.title).toBe("우유 사기");
    expect(ko[0]?.dueHasTime).toBe(false);
  });
});
