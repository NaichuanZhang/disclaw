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
}): string[] {
  const args = [
    "-m", opts.model,
    "-f", opts.wavPath,
    "-l", opts.lang,
    "-t", opts.threads,
    "-nt", // no timestamps — plain text only
    "-np", // no progress/system prints, keeps stdout clean
    "-mc", "0", // no previous-text context: stops repetition loops propagating
    "-sns", // suppress non-speech tokens
  ];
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
