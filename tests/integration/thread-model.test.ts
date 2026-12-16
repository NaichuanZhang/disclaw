import { describe, expect, it } from "vitest";
import {
  applyThreadModelChoice,
  parseModelPrefix,
  resolveThreadModel,
  resolveThreadModelChoice,
} from "../../src/shared/thread-model.js";
import { resolveLocalModelFlag } from "../../src/shared/local-model.js";
import { planSessionModel } from "../../src/shared/model-router.js";

const IDS = [
  "bedrock-claude-opus-5-5",
  "bedrock-claude-opus-5-1",
  "bedrock-claude-sonnet-5-5",
  "bedrock-claude-haiku-5-5",
  "anthropic.claude-fable-5-2",
];

describe("thread model prefix", () => {
  it("parses a leading [token]", () => {
    expect(parseModelPrefix("[local] summarize this")).toEqual({ token: "local", rest: "summarize this" });
    expect(parseModelPrefix("  [opus-5-5]hi")).toEqual({ token: "opus-5-5", rest: "hi" });
    expect(parseModelPrefix("no prefix [local]")).toBeUndefined();
    expect(parseModelPrefix("[a] too short")).toBeUndefined();
  });

  it("resolves local, auto, families, short and exact ids", () => {
    expect(resolveThreadModelChoice("local", IDS)).toEqual({ kind: "local" });
    expect(resolveThreadModelChoice("QWEN", IDS)).toEqual({ kind: "local" });
    expect(resolveThreadModelChoice("auto", IDS)).toEqual({ kind: "auto" });
    expect(resolveThreadModelChoice("opus", IDS)).toEqual({ kind: "model", id: "bedrock-claude-opus-5-5" });
    expect(resolveThreadModelChoice("fable", IDS)).toEqual({ kind: "model", id: "anthropic.claude-fable-5-2" });
    expect(resolveThreadModelChoice("opus-5-1", IDS)).toEqual({ kind: "model", id: "bedrock-claude-opus-5-1" });
    expect(resolveThreadModelChoice("bedrock-claude-sonnet-5-5", IDS)).toEqual({
      kind: "model",
      id: "bedrock-claude-sonnet-5-5",
    });
    expect(resolveThreadModelChoice("opus-5", IDS)).toEqual({ kind: "model", id: "bedrock-claude-opus-5-5" });
  });

  it("leaves unknown tokens alone", () => {
    expect(resolveThreadModelChoice("urgent", IDS)).toBeUndefined();
    expect(resolveThreadModelChoice("gpt-5", IDS)).toBeUndefined();
  });
});

describe("thread model settings", () => {
  it("local sets the local flag and clears a pin", () => {
    const s = applyThreadModelChoice({ threadModel: "x" }, { kind: "local" });
    expect(resolveLocalModelFlag(s, undefined)).toBe(true);
    expect(resolveThreadModel(s, undefined)).toBeUndefined();
  });

  it("a model pins it and opts out of a local parent", () => {
    const s = applyThreadModelChoice(undefined, { kind: "model", id: "bedrock-claude-opus-5-5" });
    expect(resolveThreadModel(s, undefined)).toBe("bedrock-claude-opus-5-5");
    expect(resolveLocalModelFlag(s, { localModel: true })).toBe(false);
  });

  it("auto opts out of a local parent without pinning", () => {
    const s = applyThreadModelChoice({ threadModel: "x" }, { kind: "auto" });
    expect(resolveThreadModel(s, undefined)).toBeUndefined();
    expect(resolveLocalModelFlag(s, { localModel: true })).toBe(false);
  });

  it("does not mutate the input", () => {
    const input = { keep: 1 };
    applyThreadModelChoice(input, { kind: "local" });
    expect(input).toEqual({ keep: 1 });
  });
});

describe("router", () => {
  it("stands down for a pinned thread", async () => {
    const plan = await planSessionModel({
      text: "hello",
      channelId: "t1",
      hasLiveSession: false,
      threadModel: "bedrock-claude-opus-5-5",
    });
    // A /model pin or env pin may legitimately win the skip first; either way
    // the router never routes a pinned thread.
    expect(plan.action).toBe("skip");
  });
});
