import { describe, expect, it } from "vitest";
import { buildUserAgentOverride, normalUserAgent, stealthEnabled } from "../../src/browser/stealth.js";

const HEADLESS = {
  product: "HeadlessChrome/147.0.7727.0",
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/147.0.0.0 Safari/537.36",
};

describe("browser stealth identity", () => {
  it("rewrites HeadlessChrome to Chrome and leaves a normal UA alone", () => {
    expect(normalUserAgent(HEADLESS.userAgent)).toBe(
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
    );
    const normal = "Mozilla/5.0 (X11; Linux x86_64) Chrome/147.0.0.0 Safari/537.36";
    expect(normalUserAgent(normal)).toBe(normal);
  });

  it("derives Google Chrome client hints from the real version", () => {
    const o = buildUserAgentOverride(HEADLESS, {}, "arm64")!;
    expect(o.userAgent).not.toContain("Headless");
    expect(o.acceptLanguage).toBe("en-US,en");
    expect(o.userAgentMetadata.brands).toEqual([
      { brand: "Google Chrome", version: "147" },
      { brand: "Chromium", version: "147" },
      { brand: "Not_A Brand", version: "24" },
    ]);
    expect(o.userAgentMetadata.fullVersion).toBe("147.0.7727.0");
    expect(o.userAgentMetadata.fullVersionList[0]).toEqual({ brand: "Google Chrome", version: "147.0.7727.0" });
    expect(o.userAgentMetadata.platform).toBe("Linux");
    expect(o.userAgentMetadata.architecture).toBe("arm");
    expect(o.userAgentMetadata.bitness).toBe("64");
    expect(o.userAgentMetadata.mobile).toBe(false);
    expect(JSON.stringify(o)).not.toContain("Headless");
    expect(buildUserAgentOverride(HEADLESS, {}, "x64")!.userAgentMetadata.architecture).toBe("x86");
  });

  it("honours BROWSER_USER_AGENT exactly", () => {
    const o = buildUserAgentOverride(HEADLESS, { BROWSER_USER_AGENT: "  Custom/1.0  " }, "x64")!;
    expect(o.userAgent).toBe("Custom/1.0");
    expect(o.userAgentMetadata.fullVersion).toBe("147.0.7727.0");
  });

  it("falls back to the UA for the version and returns null when unreadable", () => {
    expect(buildUserAgentOverride({ userAgent: HEADLESS.userAgent }, {}, "x64")!.userAgentMetadata.fullVersion).toBe(
      "147.0.0.0",
    );
    expect(buildUserAgentOverride({}, {}, "x64")).toBeNull();
    expect(buildUserAgentOverride({ product: "Chrome/147.0.1.2" }, {}, "x64")).toBeNull();
  });

  it("is on unless BROWSER_STEALTH=0", () => {
    expect(stealthEnabled({})).toBe(true);
    expect(stealthEnabled({ BROWSER_STEALTH: "1" })).toBe(true);
    expect(stealthEnabled({ BROWSER_STEALTH: "0" })).toBe(false);
  });
});
