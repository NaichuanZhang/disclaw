import { describe, it, expect } from "vitest";
import {
  buildWhisperArgs,
  collapseRepeats,
  fallbackLanguage,
  parseAllowedLangs,
  parseDetectedLanguage,
} from "../../src/audio/whisper-args.js";

const base = { model: "m.bin", wavPath: "a.wav", lang: "auto", threads: "4" };

describe("buildWhisperArgs", () => {
  it("always disables previous-text context and suppresses non-speech", () => {
    const args = buildWhisperArgs({ ...base, vadModel: null });
    expect(args.join(" ")).toContain("-mc 0");
    expect(args).toContain("-sns");
    expect(args).not.toContain("--vad");
  });

  it("adds VAD flags only when a VAD model is given", () => {
    const args = buildWhisperArgs({ ...base, vadModel: "/x/silero.bin" });
    const s = args.join(" ");
    expect(s).toContain("--vad -vm /x/silero.bin");
    expect(s).toContain("-vmsd 28");
  });
});

describe("collapseRepeats", () => {
  it("folds 3+ consecutive identical sentences", () => {
    expect(collapseRepeats("你好。小蜘蛛。小蜘蛛。小蜘蛛。小蜘蛛。再见。")).toBe(
      "你好。小蜘蛛。再见。",
    );
  });

  it("folds repeated unpunctuated lines", () => {
    expect(collapseRepeats("开始\n小蜘蛛\n小蜘蛛\n小蜘蛛\n结束")).toBe(
      "开始 小蜘蛛 结束",
    );
  });

  it("leaves a sentence said twice alone", () => {
    const t = "Okay. Okay. Let's go.";
    expect(collapseRepeats(t)).toBe(t);
  });

  it("is case and punctuation insensitive", () => {
    expect(collapseRepeats("Thanks for watching! thanks for watching. Thanks for watching")).toBe(
      "Thanks for watching!",
    );
  });

  it("returns short text unchanged", () => {
    expect(collapseRepeats("hello")).toBe("hello");
  });
});

describe("prompt + context", () => {
  it("keeps a small context and carries the prompt when one is set", () => {
    const s = buildWhisperArgs({ ...base, vadModel: null, prompt: "简体中文。" }).join(" ");
    expect(s).toContain("-mc 24");
    expect(s).toContain("--prompt 简体中文。 --carry-initial-prompt");
    expect(s).not.toContain("-np");
  });

  it("goes back to -mc 0 without a prompt", () => {
    const args = buildWhisperArgs({ ...base, vadModel: null, prompt: "  " });
    expect(args.join(" ")).toContain("-mc 0");
    expect(args).not.toContain("--prompt");
  });
});

describe("language fallback", () => {
  it("parses whisper-cli's detection line", () => {
    expect(
      parseDetectedLanguage("x\nwhisper_full_with_state: auto-detected language: de (p = 0.41)\n"),
    ).toBe("de");
    expect(parseDetectedLanguage("nothing here")).toBeNull();
  });

  it("parses the allowlist", () => {
    expect(parseAllowedLangs(" zh, EN ,")).toEqual(["zh", "en"]);
    expect(parseAllowedLangs("")).toEqual([]);
    expect(parseAllowedLangs(undefined)).toEqual([]);
  });

  it("forces the first allowed language only for an out-of-list auto detection", () => {
    const allowed = ["zh", "en"];
    expect(fallbackLanguage("auto", "de", allowed)).toBe("zh");
    expect(fallbackLanguage("auto", "en", allowed)).toBeNull();
    expect(fallbackLanguage("auto", "zh", allowed)).toBeNull();
    expect(fallbackLanguage("auto", null, allowed)).toBeNull();
    expect(fallbackLanguage("fr", "fr", allowed)).toBeNull();
    expect(fallbackLanguage("auto", "de", [])).toBeNull();
  });
});
