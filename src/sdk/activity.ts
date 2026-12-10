// ---------------------------------------------------------------------------
// SDK sessions — concise tool progress
//
// Relaying every tool call as its own `-# ⚙️ **Bash** \`…\`` line floods a
// thread: a normal coding turn makes 15–30 calls, and the exact commands are
// noise to someone reading a chat. Concise mode (the default) shows *what the
// agent is doing* instead, in one status message per stretch of tool work that
// is edited in place and collapses into a one-line tally when the agent speaks.
//
// The pattern is the one messaging-first harnesses settled on (Hermes Agent's
// `display.tool_progress: off | new | all | verbose`, per platform, with
// consolidated progress messages): a mode switch, a human-phrased live line,
// and a summary instead of a log. Labels come from a fixed table — no model
// call, so it costs nothing and adds no latency.
//
// Pure: no Discord or SDK side effects. `session.ts` owns the wiring.
// ---------------------------------------------------------------------------

import type { ChannelConfig } from "../db/index.js";
import { fmtDuration } from "../shared/format.js";

/** How tool activity is relayed to the channel. */
export const PROGRESS_MODES = ["concise", "verbose", "off"] as const;
export type ProgressMode = (typeof PROGRESS_MODES)[number];
export const DEFAULT_PROGRESS_MODE: ProgressMode = "concise";

/** The `/progress` mode stored on a channel, if any. */
export function getProgressMode(config?: ChannelConfig): ProgressMode | undefined {
  const raw = config?.settings?.toolProgress;
  return typeof raw === "string" && (PROGRESS_MODES as readonly string[]).includes(raw)
    ? (raw as ProgressMode)
    : undefined;
}

/** Buckets the tally is kept in, in the order they are listed. */
export type ActivityCategory =
  | "read"
  | "search"
  | "edit"
  | "command"
  | "web"
  | "subagent"
  | "browser"
  | "memory"
  | "discord"
  | "skill"
  | "evolve"
  | "other";

const CATEGORY_ORDER: readonly ActivityCategory[] = [
  "read",
  "search",
  "edit",
  "command",
  "web",
  "subagent",
  "browser",
  "memory",
  "discord",
  "skill",
  "evolve",
  "other",
];

/** Singular / plural noun for each bucket's count. */
const NOUNS: Record<ActivityCategory, [string, string]> = {
  read: ["file read", "files read"],
  search: ["search", "searches"],
  edit: ["edit", "edits"],
  command: ["command", "commands"],
  web: ["web lookup", "web lookups"],
  subagent: ["subagent", "subagents"],
  browser: ["browser step", "browser steps"],
  memory: ["memory lookup", "memory lookups"],
  discord: ["message", "messages"],
  skill: ["skill read", "skill reads"],
  evolve: ["code-change step", "code-change steps"],
  other: ["other step", "other steps"],
};

export interface Activity {
  category: ActivityCategory;
  /** Plain-words description of this one call, e.g. "Reading `session.ts`". */
  phrase: string;
}

const PHRASE_MAX = 80;

function clip(text: string, max = PHRASE_MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Inline-code a value without letting it break out of the backticks. */
function code(text: string, max = 48): string {
  return `\`${clip(text.replace(/`/g, "'"), max)}\``;
}

function str(input: Record<string, unknown> | undefined, key: string): string {
  const v = input?.[key];
  return typeof v === "string" ? v : "";
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** Upper-case the first letter (the model's Bash descriptions are often lower-case). */
function capitalise(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

const DISCORDCLAW = "mcp__discordclaw__";

/** Our own bridged tools, by bare name. */
function describeBridgeTool(
  name: string,
  input: Record<string, unknown> | undefined,
): Activity {
  if (/^(send_message|send_file|add_reaction|create_thread)$/.test(name)) {
    return { category: "discord", phrase: "Posting to Discord" };
  }
  if (name === "ask_user") return { category: "discord", phrase: "Waiting for your answer" };
  if (/^(get_channel_history|get_conversation_history|get_conversation_stats)$/.test(name)) {
    return { category: "read", phrase: "Reading chat history" };
  }
  if (/^(memory_|mem9_)/.test(name)) return { category: "memory", phrase: "Checking memory" };
  if (name === "read_skill" || name === "list_skill_files") {
    const skill = str(input, "skill_name");
    return { category: "skill", phrase: skill ? `Reading the ${code(skill)} skill` : "Reading a skill" };
  }
  if (name.startsWith("evolve_")) {
    return { category: "evolve", phrase: "Working on the code change" };
  }
  if (name.startsWith("browser_")) {
    const url = str(input, "url");
    return { category: "browser", phrase: url ? `Browsing ${code(hostOf(url))}` : "Using the browser" };
  }
  if (name === "schedule_followup") return { category: "other", phrase: "Scheduling a follow-up" };
  return { category: "other", phrase: `Using ${code(name)}` };
}

/** Plain-words description of one tool call. Never throws. */
export function describeActivity(rawName: unknown, rawInput: unknown): Activity {
  const name = typeof rawName === "string" && rawName ? rawName : "tool";
  const input =
    rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : undefined;

  if (name.startsWith(DISCORDCLAW)) return describeBridgeTool(name.slice(DISCORDCLAW.length), input);

  switch (name) {
    case "Read": {
      const file = str(input, "file_path");
      return { category: "read", phrase: file ? `Reading ${code(basename(file))}` : "Reading a file" };
    }
    case "Grep":
    case "Glob":
      return { category: "search", phrase: "Searching the code" };
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit": {
      const file = str(input, "file_path") || str(input, "notebook_path");
      return { category: "edit", phrase: file ? `Editing ${code(basename(file))}` : "Editing a file" };
    }
    case "Bash": {
      // The model already writes a human description for every Bash call —
      // it is exactly the "what am I doing" line this mode wants.
      const description = str(input, "description");
      return {
        category: "command",
        phrase: description ? capitalise(clip(description)) : "Running a command",
      };
    }
    case "BashOutput":
    case "KillShell":
    case "Monitor":
      return { category: "command", phrase: "Checking a background job" };
    case "WebSearch": {
      const q = str(input, "query");
      return { category: "web", phrase: q ? `Searching the web for ${code(q)}` : "Searching the web" };
    }
    case "WebFetch": {
      const url = str(input, "url");
      return { category: "web", phrase: url ? `Reading ${code(hostOf(url))}` : "Reading a web page" };
    }
    case "Agent":
    case "Task": {
      const d = str(input, "description");
      return { category: "subagent", phrase: d ? `Delegating: ${clip(d, 60)}` : "Delegating to a subagent" };
    }
    case "TodoWrite":
      return { category: "other", phrase: "Updating the plan" };
    case "ToolSearch":
      return { category: "other", phrase: "Loading tools" };
    case "Skill":
      return { category: "skill", phrase: "Loading a skill" };
  }

  // Another MCP server: mcp__<server>__<tool>
  const mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  if (mcp) return { category: "other", phrase: `Using ${code(`${mcp[1]} · ${mcp[2]}`)}` };
  return { category: "other", phrase: `Using ${code(name)}` };
}

/**
 * Tally for one stretch of tool work — from the first tool call after the
 * agent last spoke until it speaks again (or the turn ends).
 */
export class ActivityTracker {
  private readonly counts = new Map<ActivityCategory, number>();
  private current = "";
  private failures = 0;
  private readonly startedAt: number;

  constructor(private readonly now: () => number = () => Date.now()) {
    this.startedAt = now();
  }

  /** Record one tool call; it becomes the live "doing now" phrase. */
  record(name: unknown, input: unknown): Activity {
    const activity = describeActivity(name, input);
    this.counts.set(activity.category, (this.counts.get(activity.category) ?? 0) + 1);
    this.current = activity.phrase;
    return activity;
  }

  /** Count a failed tool result. */
  fail(): void {
    this.failures += 1;
  }

  get steps(): number {
    let n = 0;
    for (const c of this.counts.values()) n += c;
    return n;
  }

  /** "3 files read, 1 search, 2 commands" in a fixed order. */
  tally(): string {
    const parts: string[] = [];
    for (const category of CATEGORY_ORDER) {
      const n = this.counts.get(category);
      if (!n) continue;
      const [one, many] = NOUNS[category];
      parts.push(`${n} ${n === 1 ? one : many}`);
    }
    return parts.join(", ");
  }

  private failurePart(): string {
    return this.failures > 0 ? ` · ${this.failures} failed` : "";
  }

  /** The live line, edited in place while the stretch runs. */
  renderLive(): string {
    const phrase = this.current || "Working";
    // One step says nothing a tally would add.
    const tally = this.steps > 1 ? ` · ${this.tally()}` : "";
    return `-# ⚙️ ${phrase}…${tally}${this.failurePart()}`;
  }

  /** What the status line becomes once the stretch is over. */
  renderSummary(): string {
    const elapsed = Math.max(0, this.now() - this.startedAt);
    const icon = this.failures > 0 ? "⚠️" : "✅";
    return `-# ${icon} ${this.tally() || "done"} · ${fmtDuration(elapsed)}${this.failurePart()}`;
  }
}
