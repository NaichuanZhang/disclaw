import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCAL_LLM_BASE_URL,
  DEFAULT_LOCAL_LLM_MODEL,
  LOCAL_BRIDGE_TOOLS,
  LOCAL_BUILTIN_TOOLS,
  buildLocalModelEnv,
  getLocalModelConfig,
  resolveLocalModelFlag,
} from "../../src/shared/local-model.js";
import { buildSdkEnv } from "../../src/sdk/env.js";

describe("local model sessions", () => {
  it("is off by default", () => {
    expect(resolveLocalModelFlag(undefined, undefined)).toBe(false);
    expect(resolveLocalModelFlag({}, {})).toBe(false);
    expect(resolveLocalModelFlag({ localModel: "yes" }, undefined)).toBe(false);
  });

  it("resolves thread first, then parent", () => {
    expect(resolveLocalModelFlag(undefined, { localModel: true })).toBe(true);
    expect(resolveLocalModelFlag({ localModel: true }, undefined)).toBe(true);
    // A thread can opt out under a local channel.
    expect(resolveLocalModelFlag({ localModel: false }, { localModel: true })).toBe(false);
  });

  it("defaults to checkm8 Qwen and normalises an OpenAI-style /v1 URL", () => {
    expect(getLocalModelConfig({})).toMatchObject({
      baseUrl: DEFAULT_LOCAL_LLM_BASE_URL,
      model: DEFAULT_LOCAL_LLM_MODEL,
      contextTokens: 32768,
    });
    expect(getLocalModelConfig({ LOCAL_LLM_BASE_URL: "http://box:8080/v1/" }).baseUrl).toBe("http://box:8080");
    expect(getLocalModelConfig({ LOCAL_LLM_CONTEXT: "nope" }).contextTokens).toBe(32768);
  });

  it("points the child at the local server and never forwards cloud credentials", () => {
    const local = buildLocalModelEnv(getLocalModelConfig({ LOCAL_LLM_MODEL: "m" }));
    const env = buildSdkEnv({
      source: {
        ANTHROPIC_BASE_URL: "http://cloud",
        ANTHROPIC_AUTH_TOKEN: "secret",
        SDK_ANTHROPIC_API_KEY: "secret2",
        SDK_ANTHROPIC_BASE_URL: "http://cloud2",
        SDK_ANTHROPIC_MODEL: "cloud-model",
      },
      overrides: local,
    });
    expect(env.ANTHROPIC_BASE_URL).toBe(DEFAULT_LOCAL_LLM_BASE_URL);
    expect(env.ANTHROPIC_MODEL).toBe("m");
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("m");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("sk-local");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-local");
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("32768");
  });

  it("keeps the lean tool set small", () => {
    expect(LOCAL_BUILTIN_TOOLS).toContain("Bash");
    expect(LOCAL_BRIDGE_TOOLS).toEqual(["send_message", "send_file", "memory_search"]);
  });
});
