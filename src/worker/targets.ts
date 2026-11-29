// Target resolution: turn a plan's target hint (indexes into the task
// summary, or free-text query) into concrete tasks of the current user.
//
// Matching is deliberately conservative: a normalized substring match
// is strong, token overlap is weak, and callers treat multiple weak
// matches as ambiguous (they ask for confirmation instead of acting).

import type { Task } from "../shared/types";

export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[\s\p{P}\p{S}]+/u)
    .filter((w) => w.length >= 2);
}

export function matchScore(task: Task, query: string): number {
  const q = normalizeText(query);
  if (!q) return 0;
  const title = normalizeText(task.title);
  if (title === q) return 100;
  if (title.includes(q) || q.includes(title)) return 90;
  const qTokens = tokens(query);
  const tTokens = new Set(tokens(task.title));
  if (qTokens.length > 0) {
    const hit = qTokens.filter((w) => tTokens.has(w)).length;
    if (hit > 0) return Math.round((hit / qTokens.length) * 70);
  }
  if (task.category === query.trim().toLowerCase()) return 30;
  if ((task.notes ?? "").toLowerCase().includes(query.trim().toLowerCase())) return 25;
  return 0;
}

export interface Resolution {
  matches: Task[];
  /** True when several tasks match about equally well. */
  ambiguous: boolean;
}

export function resolveTargets(
  summary: Task[],
  targetIndexes: number[],
  targetQuery: string,
): Resolution {
  if (targetIndexes.length > 0) {
    const picked: Task[] = [];
    for (const i of targetIndexes) {
      const t = summary[i];
      if (t && !picked.includes(t)) picked.push(t);
    }
    if (picked.length > 0) return { matches: picked, ambiguous: false };
  }
  const scored = summary
    .map((task) => ({ task, score: matchScore(task, targetQuery) }))
    .filter((x) => x.score >= 40)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return { matches: [], ambiguous: false };
  const top = scored[0] as { task: Task; score: number };
  const second = scored[1];
  const ambiguous = second !== undefined && top.score - second.score < 15;
  return { matches: scored.map((x) => x.task), ambiguous };
}
