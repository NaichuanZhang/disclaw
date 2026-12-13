/**
 * Fully local/offline audio transcription via whisper.cpp.
 *
 * This is the primary local backend because it has essentially no runtime
 * dependencies: a single self-contained native binary plus a GGML model
 * file. It needs *no* Python, no pip, and no virtualenv — which matters a
 * lot on hosts where the Python packaging stack is unusable (e.g. this
 * Jetson Orin: no `pip3`, no `ensurepip`, no passwordless sudo, so the
 * NeMo/Parakeet `pip install` path can never succeed).
 *
 * Audio never leaves the machine.
 *
 * Setup (one-time, no root required — see scripts/setup-whispercpp.sh):
 *   git clone --depth 1 https://github.com/ggml-org/whisper.cpp data/asr/whisper.cpp
 *   cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j
 *   ./models/download-ggml-model.sh small
 *
 * Overrides:
 *   WHISPER_CPP_BIN    — path to the whisper-cli binary
 *   WHISPER_CPP_MODEL  — path to the .bin GGML model. Defaults to the
 *                         multilingual ggml-small.bin when present, else
 *                         falls back to the English-only ggml-base.en.bin.
 *   WHISPER_CPP_LANG   — language code passed to whisper-cli's `-l` flag
 *                         (default: "auto" — per-utterance detection, so
 *                         Chinese/English/French can be mixed across turns).
 *                         Only meaningful with a multilingual model; the
 *                         `.en` models ignore it.
 *   WHISPER_CPP_THREADS — thread count (default: 4)
 *   WHISPER_CPP_VAD    — "0" disables Silero VAD segmentation (default: on
 *                         whenever the VAD model file exists).
 *   WHISPER_CPP_VAD_MODEL — path to the Silero GGML VAD model (default:
 *                         data/asr/whisper.cpp/models/ggml-silero-v6.2.0.bin).
 *
 * Anti-hallucination defaults: `-mc 0` (no previous-text context, so one bad
 * window cannot seed a repetition loop through the rest of the file), `-sns`
 * (suppress non-speech tokens), VAD segmentation capped at 28 s per segment
 * (silence never reaches the decoder), and `collapseRepeats()` as a last-line
 * guard that folds a sentence repeated 3+ times in a row into one.
 */

import { spawn } from "child_process";
import { writeFileSync, unlinkSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { randomBytes } from "crypto";
import { fileURLToPath } from "url";
import { count } from "../metrics/counters.js";
import { P } from "../metrics/registry.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** Repo root — this file lives at <root>/src/audio/. */
const REPO_ROOT = join(__dirname, "..", "..");
const ASR_DIR = join(REPO_ROOT, "data", "asr", "whisper.cpp");

const DEFAULT_BIN = join(ASR_DIR, "build", "bin", "whisper-cli");
const MULTILINGUAL_MODEL = join(ASR_DIR, "models", "ggml-small.bin");
const ENGLISH_ONLY_MODEL = join(ASR_DIR, "models", "ggml-base.en.bin");
const DEFAULT_LANG = "auto";
const DEFAULT_VAD_MODEL = join(ASR_DIR, "models", "ggml-silero-v6.2.0.bin");

function vadModelPath(): string | null {
  if (process.env.WHISPER_CPP_VAD === "0") return null;
  const p = process.env.WHISPER_CPP_VAD_MODEL || DEFAULT_VAD_MODEL;
  return existsSync(p) ? p : null;
}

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

function binPath(): string {
  return process.env.WHISPER_CPP_BIN || DEFAULT_BIN;
}

/**
 * Prefer the multilingual model when it's present on disk, so a fresh
 * install with only the English-only model still works without an env
 * override, while a host that has downloaded ggml-small.bin gets
 * Chinese/French support for free.
 */
function defaultModelPath(): string {
  return existsSync(MULTILINGUAL_MODEL) ? MULTILINGUAL_MODEL : ENGLISH_ONLY_MODEL;
}

function modelPath(): string {
  return process.env.WHISPER_CPP_MODEL || defaultModelPath();
}

function langCode(): string {
  return process.env.WHISPER_CPP_LANG || DEFAULT_LANG;
}

function threadCount(): string {
  const raw = parseInt(process.env.WHISPER_CPP_THREADS || "", 10);
  return String(Number.isFinite(raw) && raw > 0 ? raw : 4);
}

// ---------------------------------------------------------------------------
// Small process-spawning helper
// ---------------------------------------------------------------------------

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runCommand(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: 1, stdout: "", stderr: String(err) });
      return;
    }

    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => (stdout += d.toString()));
    proc.stderr?.on("data", (d) => (stderr += d.toString()));

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          try {
            proc.kill();
          } catch {
            // ignore
          }
        }, opts.timeoutMs)
      : null;

    proc.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    proc.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: stderr + `\n${String(err)}` });
    });
  });
}

/** Trim a command's stderr/stdout down to a short, log-friendly snippet. */
function shortDetail(res: CommandResult, maxLen = 300): string {
  const raw = (res.stderr || res.stdout || "").trim();
  if (!raw) return `exit code ${res.code}, no output captured`;
  const lastLine = raw.split("\n").filter(Boolean).pop() || raw;
  return lastLine.length > maxLen ? lastLine.slice(-maxLen) : lastLine;
}

// ---------------------------------------------------------------------------
// Readiness check (cached)
// ---------------------------------------------------------------------------

let setupChecked = false;
let setupAvailable = false;
let setupPromise: Promise<boolean> | null = null;
let setupFailureReason: string | null = null;

/**
 * Check whether the whisper.cpp backend is usable: ffmpeg on PATH, the
 * native binary present and executable, and the model file present.
 * Result is cached for the process lifetime.
 */
export async function ensureWhisperCppReady(): Promise<boolean> {
  if (setupChecked) return setupAvailable;
  if (setupPromise) return setupPromise;

  setupPromise = (async () => {
    const finish = (ok: boolean, reason: string | null) => {
      setupChecked = true;
      setupAvailable = ok;
      setupFailureReason = reason;
      if (!ok) console.error(`[whispercpp] unavailable: ${reason}`);
      return ok;
    };

    const ffmpegCheck = await runCommand("ffmpeg", ["-version"], {
      timeoutMs: 5_000,
    });
    if (ffmpegCheck.code !== 0) {
      return finish(
        false,
        `ffmpeg not found on PATH (${shortDetail(ffmpegCheck)}). Install it, e.g. 'apt-get install -y ffmpeg'.`,
      );
    }

    const bin = binPath();
    if (!existsSync(bin)) {
      return finish(
        false,
        `whisper.cpp binary missing at ${bin}. Run scripts/setup-whispercpp.sh (needs cmake + g++, no root) or set WHISPER_CPP_BIN.`,
      );
    }

    const model = modelPath();
    if (!existsSync(model)) {
      return finish(
        false,
        `whisper.cpp model missing at ${model}. Run scripts/setup-whispercpp.sh or set WHISPER_CPP_MODEL.`,
      );
    }

    // Confirm the binary actually executes on this arch (catches a bad
    // build, missing shared libs, wrong architecture, etc).
    const help = await runCommand(bin, ["--help"], { timeoutMs: 10_000 });
    if (help.code !== 0) {
      return finish(
        false,
        `whisper.cpp binary at ${bin} is present but failed to execute (${shortDetail(help)}). Try rebuilding it.`,
      );
    }

    console.log(
      `[whispercpp] ready — bin=${bin} model=${model} lang=${langCode()} threads=${threadCount()} vad=${vadModelPath() ?? "off"}`,
    );
    return finish(true, null);
  })();

  return setupPromise;
}

/**
 * Diagnostic snapshot of whisper.cpp readiness, so callers can log *why*
 * the backend was skipped rather than just "transcription failed".
 */
export function getWhisperCppStatus(): {
  checked: boolean;
  ready: boolean;
  reason: string | null;
  bin: string;
  model: string;
} {
  return {
    checked: setupChecked,
    ready: setupAvailable,
    reason: setupFailureReason,
    bin: binPath(),
    model: modelPath(),
  };
}

// ---------------------------------------------------------------------------
// Download helper
// ---------------------------------------------------------------------------

async function downloadFile(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to download file: ${response.status} ${response.statusText}`,
    );
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * whisper.cpp emits bracketed non-speech annotations like `[BLANK_AUDIO]`,
 * `[MUSIC]`, `(wind blowing)` for silence/noise. Strip those so a silent
 * clip yields an empty transcript rather than junk text.
 */
function cleanTranscript(raw: string): string {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\((?:blank_audio|music|silence|inaudible)\)/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// whisper-cli core
// ---------------------------------------------------------------------------

/**
 * Run whisper-cli against an already-prepared 16kHz mono 16-bit PCM WAV file
 * and return the cleaned transcript (or null when nothing usable came out).
 *
 * Shared by both entry points: the URL path (which downloads + converts with
 * ffmpeg first) and the PCM path (which already has the right format).
 *
 * @param wavPath - path to a 16kHz mono PCM16 WAV file
 * @param label - human-readable description for the log lines
 */
async function runWhisperCli(
  wavPath: string,
  label: string,
): Promise<string | null> {
  console.log(`[whispercpp] Transcribing ${label} locally...`);
  const startedAt = Date.now();

  const result = await runCommand(
    binPath(),
    buildWhisperArgs({
      model: modelPath(),
      wavPath,
      lang: langCode(),
      threads: threadCount(),
      vadModel: vadModelPath(),
    }),
    { timeoutMs: 5 * 60 * 1000 },
  );

  if (result.code !== 0) {
    throw new Error(
      `whisper-cli failed (exit ${result.code}): ${shortDetail(result, 500)}`,
    );
  }

  // Collapse on raw lines first (a loop is usually one segment per line,
  // often unpunctuated in Chinese), then again on the joined sentences.
  const text = collapseRepeats(cleanTranscript(collapseRepeats(result.stdout)));
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

  if (!text) {
    console.log(
      `[whispercpp] Completed in ${elapsed}s but produced no speech text (silent or non-speech audio).`,
    );
    return null;
  }

  console.log(
    `[whispercpp] Transcribed in ${elapsed}s (${text.length} chars): "${text.slice(0, 100)}${text.length > 100 ? "..." : ""}"`,
  );
  return text;
}

/**
 * Minimal RIFF/WAVE header for 16-bit mono PCM.
 */
function wavHeader(sampleCount: number, sampleRate: number): Buffer {
  const dataBytes = sampleCount * 2;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * Transcribe raw 16kHz mono PCM16 samples via whisper.cpp.
 *
 * Raw-PCM entry point (kept for a future realtime voice pipeline), which
 * produce exactly the format whisper.cpp wants — so unlike the URL path there
 * is no download and no ffmpeg conversion, just a WAV header and the binary.
 *
 * Returns the transcript, or null when the backend is unavailable or the audio
 * held no usable speech.
 *
 * @param pcm16kMono - Int16Array of 16kHz mono samples
 * @param sampleRate - sample rate of the input (default 16000)
 */
export async function transcribePcm16kWhisperCpp(
  pcm16kMono: Int16Array,
  sampleRate = 16_000,
): Promise<string | null> {
  const ready = await ensureWhisperCppReady();
  if (!ready) {
    console.log(
      `[whispercpp] backend unavailable — skipping. Reason: ${setupFailureReason || "unknown"}`,
    );
    return null;
  }

  const wavPath = join(
    tmpdir(),
    `discordclaw-utterance-${randomBytes(8).toString("hex")}.16k.wav`,
  );
  const durationSec = pcm16kMono.length / sampleRate;

  try {
    writeFileSync(
      wavPath,
      Buffer.concat([
        wavHeader(pcm16kMono.length, sampleRate),
        Buffer.from(pcm16kMono.buffer, pcm16kMono.byteOffset, pcm16kMono.byteLength),
      ]),
    );

    return await runWhisperCli(wavPath, `${durationSec.toFixed(1)}s utterance`);
  } finally {
    try {
      if (existsSync(wavPath)) unlinkSync(wavPath);
    } catch {
      // ignore cleanup errors
    }
  }
}

// ---------------------------------------------------------------------------
// Transcribe
// ---------------------------------------------------------------------------

/**
 * Download and transcribe an audio file fully locally via whisper.cpp.
 * Returns the transcribed text, or null if the backend is unavailable or
 * transcription produced nothing usable.
 *
 * @param url - URL of the audio file (e.g. Discord attachment URL)
 * @param filename - Original filename (used to determine format)
 */
export async function transcribeAudioWhisperCpp(
  url: string,
  filename?: string,
): Promise<string | null> {
  count(P.audioTranscribeWhisperCpp);
  const ready = await ensureWhisperCppReady();
  if (!ready) {
    console.log(
      `[whispercpp] backend unavailable — skipping. Reason: ${setupFailureReason || "unknown"}`,
    );
    return null;
  }

  const audioBuffer = await downloadFile(url);
  const ext = filename?.split(".").pop() || "ogg";
  const rawPath = join(
    tmpdir(),
    `discordclaw-voice-${randomBytes(8).toString("hex")}.${ext}`,
  );
  const wavPath = `${rawPath}.16k.wav`;

  try {
    writeFileSync(rawPath, audioBuffer);

    // whisper.cpp requires 16kHz mono 16-bit PCM WAV input.
    const convert = await runCommand(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-i",
        rawPath,
        "-ar",
        "16000",
        "-ac",
        "1",
        "-c:a",
        "pcm_s16le",
        wavPath,
      ],
      { timeoutMs: 60_000 },
    );

    if (convert.code !== 0) {
      throw new Error(
        `ffmpeg conversion failed (exit ${convert.code}): ${shortDetail(convert, 500)}`,
      );
    }

    return await runWhisperCli(
      wavPath,
      `${filename || "voice message"} (${audioBuffer.length} bytes)`,
    );
  } finally {
    for (const p of [rawPath, wavPath]) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}
