// Workers AI task extraction.
//
// Primary path: Workers AI JSON Mode (response_format: json_schema) with a
// small, cheap model that supports structured output
// (@cf/meta/llama-3.1-8b-instruct-fast). The model id lives in one constant
// so it can be swapped when the catalogue changes.
//
// Failure handling: any error (binding missing, AI_MOCK=1, HTTP error,
// JSON Mode not met, schema validation failure, daily free-neuron budget
// exhausted) falls back to the deterministic regex extractor in
// shared/extract.ts, so chat task creation never hard-depends on the AI.

import {
  EXTRACTION_JSON_SCHEMA,
  fallbackExtract,
  validateExtraction,
} from "../shared/extract";
import type { ExtractionResult } from "../shared/types";
import { zonedParts } from "../shared/datetime";

export const EXTRACTION_MODEL = "@cf/meta/llama-3.1-8b-instruct-fast";

export interface AiBindingLike {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

function systemPrompt(now: Date, timeZone: string, locale: string): string {
  const p = zonedParts(now, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const localNow = `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
  const weekday = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][p.weekday];
  return [
    "You extract tasks from a user's message for a task manager app.",
    `Current local date and time: ${localNow} (${weekday}), timezone ${timeZone}.`,
    "Return JSON matching the provided schema.",
    "Rules:",
    "- Split the message into separate tasks when it contains several.",
    "- title: short imperative summary in the user's language, without the date/time words.",
    "- due_local: resolve relative dates (tomorrow, next Monday, 来週金曜, ...) against the current local time above; format YYYY-MM-DDTHH:mm; use 09:00 when no time is given; null when no date is mentioned.",
    "- priority: high only when urgency/importance is expressed, else none (medium/low when stated).",
    "- category: one of work, personal, shopping, health, finance, study, other.",
    "- notes: extra details from the message that do not fit the title, else null.",
    `- reply: one short friendly sentence in the user's language (locale: ${locale}) confirming what was added.`,
    "- If the message contains no task, return an empty tasks array and use reply to answer briefly.",
  ].join("\n");
}

export async function extractTasks(params: {
  ai: AiBindingLike | undefined;
  mock: boolean;
  message: string;
  now: Date;
  timeZone: string;
  locale: string;
}): Promise<ExtractionResult> {
  const { ai, mock, message, now, timeZone, locale } = params;
  if (ai && !mock) {
    try {
      const out = (await ai.run(EXTRACTION_MODEL, {
        messages: [
          { role: "system", content: systemPrompt(now, timeZone, locale) },
          { role: "user", content: message },
        ],
        response_format: {
          type: "json_schema",
          json_schema: EXTRACTION_JSON_SCHEMA,
        },
        max_tokens: 512,
        temperature: 0.1,
      })) as { response?: unknown };
      let raw: unknown = out?.response;
      if (typeof raw === "string") {
        raw = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ""));
      }
      const { tasks, reply } = validateExtraction(raw);
      return { tasks, reply, engine: "ai" };
    } catch {
      // Fall through to the deterministic extractor.
    }
  }
  return { tasks: fallbackExtract(message, now, timeZone), reply: "", engine: "fallback" };
}
