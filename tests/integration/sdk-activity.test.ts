// ---------------------------------------------------------------------------
// Concise tool progress
//
// describeActivity / ActivityTracker are pure; the session wiring is driven
// through the private relay() with a fake target, like sdk-relay.test.ts.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import {
  ActivityTracker,
  DEFAULT_PROGRESS_MODE,
  describeActivity,
  getProgressMode,
} from "../../src/sdk/activity.js";
import { SdkSession } from "../../src/sdk/session.js";
import type { SdkRelayQueue } from "../../src/sdk/relay-queue.js";
import type { ChannelConfig } from "../../src/db/index.js";

const config = (settings: Record<string, unknown>) =>
  ({ channelId: "c", settings }) as unknown as ChannelConfig;

describe("getProgressMode", () => {
  it("reads a valid mode and ignores junk", () => {
    expect(getProgressMode(config({ toolProgress: "verbose" }))).toBe("verbose");
    expect(getProgressMode(config({ toolProgress: "loud" }))).toBeUndefined();
    expect(getProgressMode(config({}))).toBeUndefined();
    expect(getProgressMode(undefined)).toBeUndefined();
    expect(DEFAULT_PROGRESS_MODE).toBe("concise");
  });
});

describe("describeActivity", () => {
  it("phrases common tools in plain words, without exact commands", () => {
    expect(describeActivity("Read", { file_path: "/a/b/session.ts" })).toEqual({
      category: "read",
      phrase: "Reading `session.ts`",
    });
    expect(describeActivity("Grep", { pattern: "foo" }).phrase).toBe("Searching the code");
    expect(describeActivity("Edit", { file_path: "/x/y.ts" }).phrase).toBe("Editing `y.ts`");
    const bash = describeActivity("Bash", { command: "rm -rf /tmp/x && ls", description: "clean scratch dir" });
    expect(bash).toEqual({ category: "command", phrase: "Clean scratch dir" });
    expect(bash.phrase).not.toContain("rm -rf");
    expect(describeActivity("Bash", { command: "ls" }).phrase).toBe("Running a command");
    expect(describeActivity("WebFetch", { url: "https://example.com/a?b" }).phrase).toBe(
      "Reading `example.com`",
    );
    expect(describeActivity("Agent", { description: "Find callers" }).phrase).toBe(
      "Delegating: Find callers",
    );
  });

  it("labels our bridged tools and other MCP servers", () => {
    expect(describeActivity("mcp__discordclaw__send_message", {}).category).toBe("discord");
    expect(describeActivity("mcp__discordclaw__memory_search", {}).phrase).toBe("Checking memory");
    expect(describeActivity("mcp__discordclaw__read_skill", { skill_name: "gmail" }).phrase).toBe(
      "Reading the `gmail` skill",
    );
    expect(describeActivity("mcp__discordclaw__evolve_write", {}).category).toBe("evolve");
    expect(describeActivity("mcp__notion__API-post-search", {}).phrase).toBe(
      "Using `notion · API-post-search`",
    );
  });

  it("never throws on odd input", () => {
    expect(describeActivity(undefined, null).phrase).toBe("Using `tool`");
    expect(describeActivity("Read", "nope").phrase).toBe("Reading a file");
    expect(describeActivity("Bash", { description: "a".repeat(500) }).phrase.length).toBeLessThanOrEqual(80);
    expect(describeActivity("Read", { file_path: "/x/we`ird.ts" }).phrase).toBe("Reading `we'ird.ts`");
  });
});

describe("ActivityTracker", () => {
  it("renders a live line and a summary tally", () => {
    let now = 0;
    const t = new ActivityTracker(() => now);
    t.record("Read", { file_path: "/a.ts" });
    expect(t.renderLive()).toBe("-# ⚙️ Reading `a.ts`…");
    t.record("Read", { file_path: "/b.ts" });
    t.record("Grep", {});
    t.record("Bash", { description: "run tests" });
    expect(t.renderLive()).toBe("-# ⚙️ Run tests… · 2 files read, 1 search, 1 command");
    t.fail();
    now = 12_000;
    expect(t.renderSummary()).toBe("-# ⚠️ 2 files read, 1 search, 1 command · 12.0s · 1 failed");
  });

  it("uses ✅ when nothing failed", () => {
    const t = new ActivityTracker(() => 0);
    t.record("Edit", { file_path: "/x.ts" });
    expect(t.renderSummary()).toBe("-# ✅ 1 edit · 0.0s");
  });
});

// ---------------------------------------------------------------------------
// Session wiring
// ---------------------------------------------------------------------------

interface Internals {
  relay: (message: unknown) => Promise<void>;
  outbound: SdkRelayQueue;
  turnProgressMode: "concise" | "verbose" | "off" | null;
  endTurn: () => void;
}

function makeSession(id: string) {
  const sent: Array<{ kind: "text" | "payload" | "edit"; content: string }> = [];
  const send = async (arg: unknown) => {
    if (typeof arg === "string") {
      sent.push({ kind: "text", content: arg });
      return;
    }
    const content = (arg as { content: string }).content;
    sent.push({ kind: "payload", content });
    return {
      edit: async (payload: { content: string }) => {
        sent.push({ kind: "edit", content: payload.content });
      },
    };
  };
  const session = new SdkSession({ id, send } as never);
  return { sent, internals: session as unknown as Internals };
}

const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input }] },
});

describe("concise progress in a session", () => {
  it("collapses many tool calls into one status message and a summary", async () => {
    const { sent, internals } = makeSession("chan-activity-1");
    internals.turnProgressMode = "concise";

    await internals.relay(toolUse("t1", "Read", { file_path: "/a/one.ts" }));
    await internals.relay(toolUse("t2", "Read", { file_path: "/a/two.ts" }));
    await internals.relay(toolUse("t3", "Bash", { command: "ls /nope", description: "List it" }));
    await internals.relay({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t3", is_error: true, content: "boom" }] },
    });
    await internals.relay({ type: "assistant", message: { content: [{ type: "text", text: "done!" }] } });
    await internals.outbound.flush();

    // One status message (sent once, then edited) — never a line per call.
    expect(sent.filter((s) => s.kind === "payload")).toHaveLength(1);
    expect(sent.filter((s) => s.kind === "text").map((s) => s.content)).toEqual(["done!"]);
    const last = sent.filter((s) => s.kind !== "text").at(-1)!.content;
    expect(last).toMatch(/^-# ⚠️ 2 files read, 1 command · .* · 1 failed$/);
    expect(sent.map((s) => s.content).join("\n")).not.toContain("ls /nope");
    // The status message lands before the reply text.
    expect(sent.findIndex((s) => s.kind === "payload")).toBeLessThan(
      sent.findIndex((s) => s.kind === "text"),
    );
  });

  it("starts a new status message after the agent speaks", async () => {
    const { sent, internals } = makeSession("chan-activity-2");
    internals.turnProgressMode = "concise";

    await internals.relay(toolUse("t1", "Grep", {}));
    await internals.relay({ type: "assistant", message: { content: [{ type: "text", text: "found it" }] } });
    await internals.relay(toolUse("t2", "Edit", { file_path: "/x.ts" }));
    internals.endTurn();
    await internals.outbound.flush();

    expect(sent.filter((s) => s.kind === "payload")).toHaveLength(2);
    const finals = sent.filter((s) => s.kind === "edit").map((s) => s.content);
    expect(finals.some((c) => c.startsWith("-# ✅ 1 search"))).toBe(true);
    expect(finals.some((c) => c.startsWith("-# ✅ 1 edit"))).toBe(true);
  });

  it("off mode relays no tool activity at all", async () => {
    const { sent, internals } = makeSession("chan-activity-3");
    internals.turnProgressMode = "off";

    await internals.relay(toolUse("t1", "Bash", { command: "ls" }));
    await internals.relay({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "x" }] },
    });
    await internals.relay({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } });
    await internals.outbound.flush();

    expect(sent.map((s) => s.content)).toEqual(["hi"]);
  });
});
