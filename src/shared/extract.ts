// Task-extraction contract shared by the Workers AI extractor, the regex
// fallback extractor and the tests.
//
// The AI is asked (via Workers AI JSON Mode, response_format json_schema)
// to return exactly this shape:
//
//   {
//     "tasks": [
//       { "title": string, "due_local": "YYYY-MM-DDTHH:mm" | null,
//         "priority": "high"|"medium"|"low"|"none",
//         "category": "work"|"personal"|"shopping"|"health"|"finance"|"study"|"other",
//         "notes": string | null }
//     ],
//     "reply": string
//   }
//
// `due_local` is a wall-clock time in the user's timezone; the server
// converts it to a UTC instant. Anything the model returns is treated as
// untrusted input and passed through validateExtraction() before use.

import { CATEGORIES, type Category, type Priority, type TaskDraft } from "./types";
import {
  addDays,
  formatLocal,
  todayIn,
  weekdayOf,
  zonedParts,
  type LocalDate,
} from "./datetime";

export const EXTRACTION_JSON_SCHEMA = {
  type: "object",
  properties: {
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          due_local: { type: ["string", "null"] },
          due_has_time: { type: "boolean" },
          priority: {
            type: "string",
            enum: ["high", "medium", "low", "none"],
          },
          category: { type: "string", enum: [...CATEGORIES] },
          notes: { type: ["string", "null"] },
        },
        required: ["title", "due_local", "due_has_time", "priority", "category", "notes"],
      },
    },
    reply: { type: "string" },
  },
  required: ["tasks", "reply"],
} as const;

const PRIORITIES: readonly string[] = ["high", "medium", "low", "none"];
const DUE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

function isValidLocalDateTime(s: string): boolean {
  if (!DUE_RE.test(s)) return false;
  const [date, time] = s.split("T") as [string, string];
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const [h, mi] = time.split(":").map(Number) as [number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** Validate and sanitize untrusted extraction output (AI or otherwise). */
export function validateExtraction(raw: unknown): { tasks: TaskDraft[]; reply: string } {
  if (typeof raw !== "object" || raw === null) throw new Error("extraction: not an object");
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.tasks)) throw new Error("extraction: tasks is not an array");
  const tasks: TaskDraft[] = [];
  for (const item of obj.tasks.slice(0, 10)) {
    if (typeof item !== "object" || item === null) continue;
    const t = item as Record<string, unknown>;
    const title = typeof t.title === "string" ? t.title.trim().slice(0, 200) : "";
    if (!title) continue;
    const due =
      typeof t.due_local === "string" && isValidLocalDateTime(t.due_local)
        ? t.due_local
        : null;
    const priority = (
      typeof t.priority === "string" && PRIORITIES.includes(t.priority)
        ? t.priority
        : "none"
    ) as Priority;
    const category = (
      typeof t.category === "string" && (CATEGORIES as readonly string[]).includes(t.category)
        ? t.category
        : "other"
    ) as Category;
    const notes =
      typeof t.notes === "string" && t.notes.trim() ? t.notes.trim().slice(0, 1000) : null;
    // A date named without a time must stay date-only: the model marks
    // it due_has_time=false and the time part is a placeholder that the
    // UI never displays. Absent field (older outputs) defaults to true.
    const dueHasTime = due === null ? true : t.due_has_time !== false;
    tasks.push({ title, dueLocal: due, dueHasTime, priority, category, notes });
  }
  const reply = typeof obj.reply === "string" ? obj.reply.slice(0, 500) : "";
  return { tasks, reply };
}

// ---------------------------------------------------------------------------
// Regex fallback extractor.
//
// Used when Workers AI is unavailable, errors, exceeds the free neuron
// budget, or returns output that fails validation. It understands a
// deterministic set of date expressions: full coverage for English and
// Japanese, relative days / in-N-days / weekday names / common time
// notations for the other ten locales, plus explicit dates everywhere,
// so task creation never hard-depends on the AI.
// ---------------------------------------------------------------------------

const WEEKDAYS_EN: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};
const WEEKDAYS_JA: Record<string, number> = {
  日: 0, 月: 1, 火: 2, 水: 3, 木: 4, 金: 5, 土: 6,
};

interface ParsedDue {
  local: string;
  /** The matched source text, removed from the title. */
  matched: string;
  /** Extra source fragments that belong to the same date phrase but
   * are not contiguous with `matched` (e.g. 来週 next to 月曜); also
   * removed from the title. */
  strip?: string[];
  /** True only when the text named an explicit time of day. */
  hasTime: boolean;
}

function parseTime(text: string): { hour: number; minute: number; matched: string } | null {
  let m = /(\d{1,2}):(\d{2})\s*(am|pm)?/i.exec(text);
  if (m) {
    let hour = Number(m[1]);
    const minute = Number(m[2]);
    const ap = (m[3] ?? "").toLowerCase();
    if (ap === "pm" && hour < 12) hour += 12;
    if (ap === "am" && hour === 12) hour = 0;
    if (hour <= 23 && minute <= 59) return { hour, minute, matched: m[0] };
  }
  m = /(\d{1,2})\s*(am|pm)\b/i.exec(text);
  if (m) {
    let hour = Number(m[1]);
    if ((m[2] ?? "").toLowerCase() === "pm" && hour < 12) hour += 12;
    if ((m[2] ?? "").toLowerCase() === "am" && hour === 12) hour = 0;
    return { hour, minute: 0, matched: m[0] };
  }
  // 午前/午後 must be tried before the bare N時 pattern, or 午後3時 parses as 03:00.
  m = /(午前|午後)\s*(\d{1,2})時(?:(\d{1,2})分)?/.exec(text);
  if (m) {
    let hour = Number(m[2]);
    if (m[1] === "午後" && hour < 12) hour += 12;
    if (m[1] === "午前" && hour === 12) hour = 0;
    return { hour, minute: m[3] ? Number(m[3]) : 0, matched: m[0] };
  }
  m = /(\d{1,2})時(?:(\d{1,2})分)?/.exec(text);
  if (m) {
    const hour = Number(m[1]);
    const minute = m[2] ? Number(m[2]) : 0;
    if (hour <= 23 && minute <= 59) return { hour, minute, matched: m[0] };
  }
  // Korean 오전/오후 N시.
  m = /(오전|오후)\s*(\d{1,2})시(?:\s*(\d{1,2})분)?/.exec(text);
  if (m) {
    let hour = Number(m[2]);
    if (m[1] === "오후" && hour < 12) hour += 12;
    if (m[1] === "오전" && hour === 12) hour = 0;
    return { hour, minute: m[3] ? Number(m[3]) : 0, matched: m[0] };
  }
  // Chinese 上午/下午 N点.
  m = /(上午|下午)\s*(\d{1,2})[点點](?:(\d{1,2})分)?/.exec(text);
  if (m) {
    let hour = Number(m[2]);
    if (m[1] === "下午" && hour < 12) hour += 12;
    if (m[1] === "上午" && hour === 12) hour = 0;
    return { hour, minute: m[3] ? Number(m[3]) : 0, matched: m[0] };
  }
  // German "15 Uhr" / "15 Uhr 30".
  m = /(\d{1,2})\s*uhr(?:\s*(\d{1,2}))?/i.exec(text);
  if (m) {
    const hour = Number(m[1]);
    const minute = m[2] ? Number(m[2]) : 0;
    if (hour <= 23 && minute <= 59) return { hour, minute, matched: m[0] };
  }
  // French / Portuguese "15h" / "15h30".
  m = /(\d{1,2})h(\d{2})?\b/.exec(text);
  if (m) {
    const hour = Number(m[1]);
    const minute = m[2] ? Number(m[2]) : 0;
    if (hour <= 23 && minute <= 59) return { hour, minute, matched: m[0] };
  }
  return null;
}

function nextWeekday(from: LocalDate, target: number, strictlyNextWeek: boolean): LocalDate {
  const cur = weekdayOf(from);
  let delta = (target - cur + 7) % 7;
  if (strictlyNextWeek) delta += 7; // "next X" / 来週X曜 = that weekday of next week
  // Bare weekday name: delta 0 means today itself.
  return addDays(from, delta);
}

export function parseDue(text: string, now: Date, timeZone: string): ParsedDue | null {
  const today = todayIn(now, timeZone);
  const time = parseTime(text);
  const hour = time?.hour ?? 9;
  const minute = time?.minute ?? 0;
  const lower = text.toLowerCase();

  const explicit = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(text);
  if (explicit) {
    return {
      local: formatLocal(
        { year: Number(explicit[1]), month: Number(explicit[2]), day: Number(explicit[3]) },
        hour,
        minute,
      ),
      matched: explicit[0], hasTime: time !== null,
    };
  }
  const mdJa = /(\d{1,2})月(\d{1,2})日/.exec(text);
  if (mdJa) {
    let year = today.year;
    const cand = { year, month: Number(mdJa[1]), day: Number(mdJa[2]) };
    if (
      cand.month < today.month ||
      (cand.month === today.month && cand.day < today.day)
    ) {
      cand.year = year + 1;
    }
    return { local: formatLocal(cand, hour, minute), matched: mdJa[0], hasTime: time !== null };
  }
  // Multilingual relative days (es/fr/de/pt-BR/ko/zh-Hans/zh-Hant/id/ar).
  // The Workers AI path is primary for signed-in chat; this widens the
  // deterministic fallback so a degraded mode still understands the
  // user's language. Matched text comes from the original string so
  // the title cleanup in fallbackExtract can strip it.
  // Note: JS \b is ASCII-based, so a trailing \b after "amanhã" never
  // matches (ã is not in \w). Use a Unicode-letter lookahead instead.
  const tomorrowI18n =
    /\b(mañana|demain|morgen|amanhã|besok)(?![\p{L}])|내일|明天|明日|あした|غد[\u064B-\u0652]?ا[\u064B-\u0652]?/iu.exec(text);
  if (tomorrowI18n && !/\btomorrow\b/.test(lower)) {
    return {
      local: formatLocal(addDays(today, 1), hour, minute),
      matched: tomorrowI18n[0],
      hasTime: time !== null,
    };
  }
  const todayI18n =
    /\b(hoy|heute|hoje)\b|aujourd'hui|오늘|今天|今日|hari ini|اليوم|आज/i.exec(text);
  if (todayI18n && !/\btoday\b/.test(lower)) {
    return { local: formatLocal(today, hour, minute), matched: todayI18n[0], hasTime: time !== null };
  }
  const inDaysI18n =
    /\ben\s+(\d+)\s+d[ií]as?\b/i.exec(text) ??
    /\bdans\s+(\d+)\s+jours?\b/i.exec(text) ??
    /\bin\s+(\d+)\s+tagen?\b/i.exec(text) ??
    /\bem\s+(\d+)\s+dias?\b/i.exec(text) ??
    /(\d+)\s*일\s*(?:후|뒤)/.exec(text) ??
    /(\d+)\s*天后/.exec(text) ??
    /(\d+)\s*hari\s+lagi/i.exec(text);
  if (inDaysI18n) {
    return {
      local: formatLocal(addDays(today, Number(inDaysI18n[1])), hour, minute),
      matched: inDaysI18n[0],
      hasTime: time !== null,
    };
  }
  if (/\btomorrow\b/.test(lower) || text.includes("明日") || text.includes("あした")) {
    const matched = /\btomorrow\b/.exec(lower)?.[0] ?? (text.includes("明日") ? "明日" : "あした");
    return { local: formatLocal(addDays(today, 1), hour, minute), matched, hasTime: time !== null };
  }
  if (/\btoday\b/.test(lower) || text.includes("今日")) {
    const matched = /\btoday\b/.exec(lower)?.[0] ?? "今日";
    return { local: formatLocal(today, hour, minute), matched, hasTime: time !== null };
  }
  const inDays = /\bin\s+(\d+)\s+days?\b/.exec(lower) ?? /(\d+)\s*日後/.exec(text);
  if (inDays) {
    return {
      local: formatLocal(addDays(today, Number(inDays[1])), hour, minute),
      matched: inDays[0],
      hasTime: time !== null,
    };
  }
  const nextWk = /\bnext\s+week\b/.exec(lower) ?? /来週/.exec(text);
  const enWeekday = /\b(next\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/.exec(lower);
  if (enWeekday) {
    const target = WEEKDAYS_EN[enWeekday[2] ?? ""] ?? 0;
    const d = nextWeekday(today, target, Boolean(enWeekday[1]));
    return { local: formatLocal(d, hour, minute), matched: enWeekday[0], hasTime: time !== null };
  }
  const jaWeekday = /(来週)?([日月火水木金土])曜/.exec(text);
  if (jaWeekday) {
    const target = WEEKDAYS_JA[jaWeekday[2] ?? ""] ?? 0;
    const d = nextWeekday(today, target, Boolean(jaWeekday[1]) || Boolean(nextWk));
    // 来週 may sit apart from the weekday (来週の月曜): it is part of
    // the same date phrase, so strip it from the title as well.
    const strip =
      nextWk && !jaWeekday[1] && !jaWeekday[0].includes(nextWk[0]) ? [nextWk[0]] : undefined;
    return { local: formatLocal(d, hour, minute), matched: jaWeekday[0], strip, hasTime: time !== null };
  }
  // Weekday names in the remaining locales. Group 1 (or the trailing
  // group for Indonesian) marks the "next week" reading where the
  // language expresses it that way.
  const weekdayI18n: Array<{
    re: RegExp;
    map: Record<string, number>;
    strict: (m: RegExpExecArray) => boolean;
    day: (m: RegExpExecArray) => string;
  }> = [
    {
      re: /\b(próximo|siguiente)?\s*(lunes|martes|miércoles|miercoles|jueves|viernes|sábado|sabado|domingo)\b/i,
      map: { lunes: 1, martes: 2, "miércoles": 3, miercoles: 3, jueves: 4, viernes: 5, "sábado": 6, sabado: 6, domingo: 0 },
      strict: (m) => Boolean(m[1]),
      day: (m) => (m[2] ?? "").toLowerCase(),
    },
    {
      re: /\b(prochain)?\s*(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/i,
      map: { lundi: 1, mardi: 2, mercredi: 3, jeudi: 4, vendredi: 5, samedi: 6, dimanche: 0 },
      strict: (m) => Boolean(m[1]),
      day: (m) => (m[2] ?? "").toLowerCase(),
    },
    {
      re: /\b(nächsten|nächste)?\s*(montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonnabend|sonntag)\b/i,
      map: { montag: 1, dienstag: 2, mittwoch: 3, donnerstag: 4, freitag: 5, samstag: 6, sonnabend: 6, sonntag: 0 },
      strict: (m) => Boolean(m[1]),
      day: (m) => (m[2] ?? "").toLowerCase(),
    },
    {
      re: /\b(próxima|próximo)?\s*(segunda|terça|terca|quarta|quinta|sexta|sábado|sabado|domingo)(?:-feira)?\b/i,
      map: { segunda: 1, "terça": 2, terca: 2, quarta: 3, quinta: 4, sexta: 5, "sábado": 6, sabado: 6, domingo: 0 },
      strict: (m) => Boolean(m[1]),
      day: (m) => (m[2] ?? "").toLowerCase(),
    },
    {
      re: /(다음\s*)?(월|화|수|목|금|토|일)요일/,
      map: { 월: 1, 화: 2, 수: 3, 목: 4, 금: 5, 토: 6, 일: 0 },
      strict: (m) => Boolean(m[1]),
      day: (m) => m[2] ?? "",
    },
    {
      re: /(下(?:个|個)?\s*)?(?:星期|周|週)([一二三四五六日天])/,
      map: { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 },
      strict: (m) => Boolean(m[1]),
      day: (m) => m[2] ?? "",
    },
    {
      re: /\b(senin|selasa|rabu|kamis|jumat|sabtu|minggu)(\s+depan)?\b/i,
      map: { senin: 1, selasa: 2, rabu: 3, kamis: 4, jumat: 5, sabtu: 6, minggu: 0 },
      strict: (m) => Boolean(m[2]),
      day: (m) => (m[1] ?? "").toLowerCase(),
    },
  ];
  for (const w of weekdayI18n) {
    const m = w.re.exec(text);
    if (m) {
      const target = w.map[w.day(m)];
      if (target === undefined) continue;
      const d = nextWeekday(today, target, w.strict(m));
      return { local: formatLocal(d, hour, minute), matched: m[0], hasTime: time !== null };
    }
  }
  if (nextWk) {
    return { local: formatLocal(addDays(today, 7), hour, minute), matched: nextWk[0], hasTime: time !== null };
  }
  if (time) {
    // A bare time means today at that time (or tomorrow if already past).
    const p = zonedParts(now, timeZone);
    const past = time.hour < p.hour || (time.hour === p.hour && time.minute <= p.minute);
    return {
      local: formatLocal(past ? addDays(today, 1) : today, time.hour, time.minute),
      matched: time.matched,
      hasTime: true,
    };
  }
  return null;
}

const PRIORITY_PATTERNS: Array<{ re: RegExp; priority: Priority }> = [
  { re: /\b(urgent|asap|critical|high priority)\b/i, priority: "high" },
  { re: /重要|緊急|高優先/, priority: "high" },
  { re: /\bmedium priority\b/i, priority: "medium" },
  { re: /\blow priority\b/i, priority: "low" },
  { re: /低優先/, priority: "low" },
];

const CATEGORY_PATTERNS: Array<{ re: RegExp; category: Category }> = [
  { re: /\b(buy|groceries|shopping|store)\b/i, category: "shopping" },
  { re: /買い|買う|スーパー/, category: "shopping" },
  { re: /\b(meeting|report|email|presentation|deadline|project|client)\b/i, category: "work" },
  { re: /会議|仕事|レポート|資料|メール/, category: "work" },
  { re: /\b(doctor|dentist|gym|medicine|health|workout)\b/i, category: "health" },
  { re: /病院|医者|歯医者|運動|ジム|薬/, category: "health" },
  { re: /\b(pay|bill|bank|rent|invoice|tax)\b/i, category: "finance" },
  { re: /支払|銀行|家賃|請求/, category: "finance" },
  { re: /\b(study|exam|homework|read|course)\b/i, category: "study" },
  { re: /勉強|試験|宿題|読書/, category: "study" },
];

/** Split a message into multiple task segments (EN/JA separators). */
export function splitSegments(message: string): string[] {
  return message
    .split(/\n|;|；|、and\s+|,\s+and\s+|と、|、/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Remove one date/time fragment (first occurrence) from a title,
 * together with a Japanese particle glued directly to it (明日の,
 * 15時に, 月曜までに …). Removing the bare fragment used to leave
 * those particles behind as title residue ("の に歯医者").
 */
function stripFragment(title: string, fragment: string): string {
  if (!fragment) return title;
  const esc = fragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Case-insensitive: parseDue matches some fragments against the
  // lowercased text ("friday") while the title keeps its case.
  return title.replace(new RegExp(`${esc}(?:までに|まで|の|に|へ|から)?`, "i"), " ");
}

/**
 * Final title polish after fragment removal: drop edge punctuation,
 * orphaned Arabic diacritics (a tanwin left behind when its word was
 * removed), and dangling English prepositions that used to attach to
 * the removed date ("Submit the report by Friday" -> the "by" goes
 * with the date, not the title).
 */
export function polishTitle(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim();
  let prev = "";
  while (s !== prev) {
    prev = s;
    s = s
      .replace(/^[\s,、。，.:：;；・]+/, "")
      .replace(/[\s,、。，.:：;；・]+$/, "")
      .replace(/^[\u064B-\u0652\u0670]+/, "")
      .replace(/^(by|at|on|before|until|due)\s+/i, "")
      .replace(/\s+(by|at|on|before|until|due)$/i, "")
      .trim();
  }
  return s;
}

export function fallbackExtract(message: string, now: Date, timeZone: string): TaskDraft[] {
  const segments = splitSegments(message);
  const drafts: TaskDraft[] = [];
  for (const seg of segments) {
    const due = parseDue(seg, now, timeZone);
    let title = seg;
    if (due) {
      title = stripFragment(title, due.matched);
      for (const extra of due.strip ?? []) title = stripFragment(title, extra);
    }
    const time = parseTime(seg);
    if (time && due) title = stripFragment(title, time.matched);
    for (const p of PRIORITY_PATTERNS) title = title.replace(p.re, " ");
    title = polishTitle(
      title
        .replace(/^(please|remind me to|remember to|todo:?|task:?)\s+/i, "")
        .replace(/^(タスク|やること)[:：]?\s*/, ""),
    );
    if (!title) continue;
    const priority =
      PRIORITY_PATTERNS.find((p) => p.re.test(seg))?.priority ?? "none";
    const category =
      CATEGORY_PATTERNS.find((c) => c.re.test(seg))?.category ?? "other";
    drafts.push({
      title: title.slice(0, 200),
      dueLocal: due?.local ?? null,
      dueHasTime: due ? due.hasTime : true,
      priority,
      category,
      notes: null,
    });
  }
  return drafts.slice(0, 10);
}
