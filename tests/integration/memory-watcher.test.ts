import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// memory.ts pulls in the db graph, so guard the behaviour at source level
// (same approach as daemon-wiring.test.ts).
const src = readFileSync(join(__dirname, "../../src/memory/memory.ts"), "utf-8");

describe("memory watcher", () => {
  it("never watches recursively (data/sdk holds 100k+ entries; ENOSPC crash)", () => {
    expect(src).not.toMatch(/watch\([^)]*recursive:\s*true/);
    expect(src).toMatch(/watch\(dir, \{ recursive: false \}/);
  });

  it("watches only MEMORY.md's dir and memory/", () => {
    expect(src).toMatch(/for \(const dir of \[DATA_DIR, MEMORY_DIR\]\)/);
  });

  it("handles watcher errors instead of crashing", () => {
    expect(src).toMatch(/w\.on\("error"/);
    expect(src).toMatch(/catch \(err\)[\s\S]*Could not watch/);
  });
});
