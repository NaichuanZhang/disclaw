/**
 * Pure helpers for the whisper.cpp backend (no imports, so tests never pull
 * in the db/metrics module graph). See whispercpp-transcribe.ts.
 */

/**
 * Build the whisper-cli argument list. Pure, so the flag set is testable.
 * `vadModel` null = no VAD flags (model missing or disabled).
 */
export function buildWhisperArgs(opts: {
  model: string;
  wavPath: string;
  lang: string;
  threads: string;
  vadModel: string | null;
  /** Initial prompt; empty/undefined = none. */
  prompt?: string;
}): string[] {
  const prompt = opts.prompt?.trim() || "";
  const args = [
    "-m", opts.model,
    "-f", opts.wavPath,
    "-l", opts.lang,
    "-t", opts.threads,
    "-nt", // no timestamps — plain text only
    // No -np: system prints go to stderr (stdout stays clean) and we need
    // the "auto-detected language" line from it for the language fallback.
    // Max context: 0 stops repetition loops propagating, but whisper.cpp then
    // drops the initial prompt too — so with a prompt keep a small window
    // (the carried prompt fills most of it) instead.
    "-mc", prompt ? "24" : "0",
    "-sns", // suppress non-speech tokens
  ];
  if (prompt) args.push("--prompt", prompt, "--carry-initial-prompt");
  if (opts.vadModel) {
    args.push(
      "--vad",
      "-vm", opts.vadModel,
      "-vmsd", "28", // split speech longer than 28 s (stay inside one 30 s window)
      "-vsd", "500", // need 500 ms of silence to split
      "-vp", "200", // pad segments so soft onsets/endings survive
    );
  }
  return args;
}

/**
 * Fold any sentence repeated 3+ times consecutively into a single copy — the
 * signature of a Whisper decoding loop. Two in a row is left alone (people do
 * say things twice). Splits on CJK and Latin sentence punctuation; comparison
 * ignores case, whitespace and trailing punctuation.
 */
export function collapseRepeats(text: string, minRun = 3): string {
  const parts = text.match(/[^。！？!?.；;\n]+[。！？!?.；;]*\s*/g);
  if (!parts || parts.length < minRun) return text;
  const norm = (x: string) =>
    x.toLowerCase().replace(/[\s。！？!?.,，；;、]+/g, "");
  const out: string[] = [];
  let i = 0;
  while (i < parts.length) {
    let j = i + 1;
    const key = norm(parts[i]);
    while (j < parts.length && key && norm(parts[j]) === key) j++;
    const run = j - i;
    if (run >= minRun) out.push(parts[i]);
    else out.push(...parts.slice(i, j));
    i = j;
  }
  return out.join("").replace(/\s+/g, " ").trim();
}

/** Default initial prompt: steers Mandarin output to Simplified + punctuation. */
export const DEFAULT_WHISPER_PROMPT = "以下是普通话的句子，使用简体中文。";

/** Parse whisper-cli's `auto-detected language: xx (p = …)` stderr line. */
export function parseDetectedLanguage(stderr: string): string | null {
  const m = stderr.match(/auto-detected language:\s*([a-z]{2,3})\b/i);
  return m ? m[1].toLowerCase() : null;
}

/** Parse a comma-separated language allowlist ("zh,en"); empty → []. */
export function parseAllowedLangs(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Decide whether an auto-detected run must be redone with a forced language.
 * Returns the language to force, or null to keep the result. Only applies when
 * the request was `auto`, an allowlist exists, and the detected language is
 * known and outside it.
 */
export function fallbackLanguage(
  requested: string,
  detected: string | null,
  allowed: string[],
): string | null {
  if (requested !== "auto" || allowed.length === 0 || !detected) return null;
  return allowed.includes(detected) ? null : allowed[0];
}
