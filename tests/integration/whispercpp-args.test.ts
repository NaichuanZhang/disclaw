import { describe, it, expect } from "vitest";
import {
  buildWhisperArgs,
  collapseRepeats,
} from "../../src/audio/whispercpp-transcribe.js";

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
