// ---------------------------------------------------------------------------
// Per-thread model choice — start a thread on a chosen model.
//
// Two entry points share this module: `/thread prompt: model:` and a leading
// `[model]` prefix on a top-level message that opens a thread. Both resolve a
// user token into a choice, then write it onto the *thread's* settings before
// its session starts:
//
//   local      → settings.localModel = true        (see shared/local-model.ts)
//   <model id> → settings.threadModel = <id>, localModel = false
//   auto       → neither pinned; localModel = false (router decides)
//
// A pinned `threadModel` is passed as `modelOverride` on every new child of the
// thread, so an idle reap or a restart comes back on the same model, and it
// outranks the bot-wide `/model` pin and `SDK_ANTHROPIC_MODEL` — it is the most
// specific explicit choice there is. The router stands down for pinned threads.
//
// Pure: no db, no network. Catalog ids are passed in.
// ---------------------------------------------------------------------------

import { pickByFamily } from "./models.js";
import { LOCAL_MODEL_SETTING } from "./local-model.js";

export const THREAD_MODEL_SETTING = "threadModel";

const FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"];

export type ThreadModelChoice =
  | { kind: "local" }
  | { kind: "auto" }
  | { kind: "model"; id: string };

function short(id: string): string {
  return id.replace(/^(?:bedrock|anthropic)[-.]claude-/, "").replace(/^claude-/, "").toLowerCase();
}

/**
 * Turn a user token (`local`, `auto`, `opus`, `opus-5-5`, an exact catalog id)
 * into a choice. Undefined when it names nothing we know — callers must then
 * leave the text alone (a `[urgent]` prefix is just text).
 */
export function resolveThreadModelChoice(
  token: string,
  ids: readonly string[],
): ThreadModelChoice | undefined {
  const t = token.trim().toLowerCase();
  if (!t) return undefined;
  if (t === "local" || t === "qwen") return { kind: "local" };
  if (t === "auto" || t === "router") return { kind: "auto" };

  const exact = ids.find((id) => id.toLowerCase() === t);
  if (exact) return { kind: "model", id: exact };

  const byShort = ids.find((id) => short(id) === t);
  if (byShort) return { kind: "model", id: byShort };

  if (FAMILIES.includes(t)) {
    const newest = pickByFamily(t, ids);
    if (newest) return { kind: "model", id: newest };
  }

  // A version-less or partial short name, e.g. "opus-5" or "sonnet-5": newest
  // of the matching ids.
  const partial = ids.filter((id) => short(id).startsWith(t));
  if (partial.length > 0) {
    const fam = FAMILIES.find((f) => t.startsWith(f));
    return { kind: "model", id: (fam && pickByFamily(fam, partial)) || partial[0] };
  }
  return undefined;
}

/**
 * A leading `[token]` on a message. Returns the token and the remaining text,
 * or undefined when the message does not start with a bracketed token.
 */
export function parseModelPrefix(text: string): { token: string; rest: string } | undefined {
  const m = /^\s*\[([A-Za-z0-9._:-]{2,80})\]\s*/.exec(text);
  if (!m) return undefined;
  return { token: m[1], rest: text.slice(m[0].length) };
}

/** Settings with the choice applied. Never mutates the input. */
export function applyThreadModelChoice(
  settings: Record<string, unknown> | undefined,
  choice: ThreadModelChoice,
): Record<string, unknown> {
  const next = { ...(settings ?? {}) };
  if (choice.kind === "local") {
    next[LOCAL_MODEL_SETTING] = true;
    delete next[THREAD_MODEL_SETTING];
  } else if (choice.kind === "model") {
    next[THREAD_MODEL_SETTING] = choice.id;
    next[LOCAL_MODEL_SETTING] = false;
  } else {
    delete next[THREAD_MODEL_SETTING];
    next[LOCAL_MODEL_SETTING] = false;
  }
  return next;
}

/** The pinned model for a thread: its own row first, then the parent. */
export function resolveThreadModel(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): string | undefined {
  for (const s of [own, parent]) {
    const v = s?.[THREAD_MODEL_SETTING];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

/** Human label for a choice, for confirmations. */
export function describeThreadModelChoice(choice: ThreadModelChoice): string {
  if (choice.kind === "local") return "🏠 local";
  if (choice.kind === "auto") return "🧭 auto";
  return `📌 \`${short(choice.id)}\``;
}
