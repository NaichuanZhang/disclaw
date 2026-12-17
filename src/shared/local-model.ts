// ---------------------------------------------------------------------------
// Local model sessions — a thread whose SDK child talks to a self-hosted
// llama.cpp / llama-swap server (default: Qwen4 on checkm8) instead of the
// cloud proxy.
//
// llama.cpp serves Anthropic's `/v1/messages` + `/v1/messages/count_tokens`
// natively, so the bundled Claude Code CLI can point straight at it with
// ANTHROPIC_BASE_URL — no translation proxy. Off by default: only a channel or
// thread with `settings.localModel === true` (set by `/local mode:on`) is
// affected. Thread row first, then the parent, so a thread can opt out under a
// local channel (`false` on the thread wins).
//
// Pure apart from reading process.env — no db import, so it is testable and
// importable from the session without widening its module graph.
// ---------------------------------------------------------------------------

export const DEFAULT_LOCAL_LLM_BASE_URL = "http://checkm8.tail77d7b.ts.net:8080";
export const DEFAULT_LOCAL_LLM_MODEL = "qwen4-35b-a3b";
export const DEFAULT_LOCAL_LLM_CONTEXT = 32768;
export const DEFAULT_LOCAL_LLM_MAX_OUTPUT = 8192;

/** Settings key on `channel_configs.settings`. */
export const LOCAL_MODEL_SETTING = "localModel";

/**
 * Lean tool set for local sessions. A 32K window cannot hold the full Claude
 * Code preset plus ~60 bridged tool schemas and still leave room to talk.
 */
export const LOCAL_BUILTIN_TOOLS: readonly string[] = ["Bash", "Read", "Write", "Edit", "Grep", "Glob"];
export const LOCAL_BRIDGE_TOOLS: readonly string[] = ["send_message", "send_file", "memory_search"];

export interface LocalModelConfig {
  baseUrl: string;
  model: string;
  contextTokens: number;
  maxOutputTokens: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function getLocalModelConfig(source: NodeJS.ProcessEnv = process.env): LocalModelConfig {
  const baseUrl = (source.LOCAL_LLM_BASE_URL?.trim() || DEFAULT_LOCAL_LLM_BASE_URL)
    // The CLI appends /v1/messages itself; tolerate an OpenAI-style …/v1 value.
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
  return {
    baseUrl,
    model: source.LOCAL_LLM_MODEL?.trim() || DEFAULT_LOCAL_LLM_MODEL,
    contextTokens: positiveInt(source.LOCAL_LLM_CONTEXT, DEFAULT_LOCAL_LLM_CONTEXT),
    maxOutputTokens: positiveInt(source.LOCAL_LLM_MAX_OUTPUT, DEFAULT_LOCAL_LLM_MAX_OUTPUT),
  };
}

/**
 * Resolve the flag thread-first, then parent. Only an explicit boolean counts;
 * anything else (unset, garbage) is "not decided here".
 */
export function resolveLocalModelFlag(
  own: Record<string, unknown> | undefined,
  parent: Record<string, unknown> | undefined,
): boolean {
  const mine = own?.[LOCAL_MODEL_SETTING];
  if (typeof mine === "boolean") return mine;
  const theirs = parent?.[LOCAL_MODEL_SETTING];
  return theirs === true;
}

/**
 * Env overrides that point an SDK child at the local server. Applied last by
 * `buildSdkEnv`, so they beat `SDK_ANTHROPIC_*` and the cloud credentials.
 * The cloud auth token is replaced (not just shadowed) so it is never sent to
 * the local box.
 */
export function buildLocalModelEnv(cfg: LocalModelConfig = getLocalModelConfig()): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: cfg.baseUrl,
    ANTHROPIC_API_KEY: "sk-local",
    ANTHROPIC_AUTH_TOKEN: "sk-local",
    ANTHROPIC_MODEL: cfg.model,
    // Background calls (titles, summaries, compaction helpers) ask for these
    // aliases; the local server only knows one model id.
    ANTHROPIC_SMALL_FAST_MODEL: cfg.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: cfg.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: cfg.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: cfg.model,
    CLAUDE_CODE_SUBAGENT_MODEL: cfg.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_ATTRIBUTION_HEADER: "0",
    // The CLI assumes a 1M window for an unknown model id; tell it the truth so
    // it compacts before llama.cpp rejects the prompt.
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(cfg.contextTokens),
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(cfg.contextTokens),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(cfg.maxOutputTokens),
    // A cold llama-swap load takes minutes before the first byte.
    API_TIMEOUT_MS: "600000",
    // Tool search answers ToolSearch with Anthropic-only `tool_reference`
    // content blocks; llama.cpp's Jinja chat templates raise on them (API 500)
    // and the block stays in the transcript, so every resume fails again.
    // Load every tool up front instead.
    ENABLE_TOOL_SEARCH: "false",
  };
}

/**
 * Bridged tools a local child never gets, lean or full: a local model is for
 * simple-to-medium work and must not be able to modify the bot.
 */
export const LOCAL_DENIED_BRIDGE_TOOLS: readonly string[] = [
  "evolve_start",
  "evolve_read",
  "evolve_write",
  "evolve_bash",
  "evolve_propose",
  "evolve_suggest",
  "evolve_cancel",
  "evolve_review",
  "evolve_merge",
];

/** Below this window the full claude_code preset + tool schemas do not fit. */
export const LEAN_CONTEXT_THRESHOLD = 65536;

/**
 * Lean (short prompt, 6 built-ins + 3 bridged tools) or full (normal preset,
 * skills, project CLAUDE.md, every bridged tool except evolve_*).
 * `LOCAL_LLM_LEAN=on|off|auto` (default auto: lean below 64K context).
 */
export function isLeanLocal(source: NodeJS.ProcessEnv = process.env): boolean {
  const mode = (source.LOCAL_LLM_LEAN ?? "auto").trim().toLowerCase();
  if (["on", "1", "true", "yes"].includes(mode)) return true;
  if (["off", "0", "false", "no"].includes(mode)) return false;
  return getLocalModelConfig(source).contextTokens < LEAN_CONTEXT_THRESHOLD;
}

/** Replaces the evolution rules in a full local session's prompt. */
export const LOCAL_NO_EVOLVE_NOTE = [
  "",
  "",
  "## Local model limits",
  "",
  "You are running on a local model for simple-to-medium tasks. You cannot",
  "modify the bot's own source code (there are no evolve_* tools here) and must",
  "not edit `src/`, TypeScript files, `start.sh` or `migrations/` with any tool.",
  "If the user asks for a change to the bot itself, or for work that needs",
  "stronger reasoning, tell them to start a cloud thread for it.",
].join("\n");
