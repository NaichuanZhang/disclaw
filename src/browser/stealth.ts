// ---------------------------------------------------------------------------
// Browser — normal-Chrome identity
//
// Headless Chromium announces itself: "HeadlessChrome/<v>" in the User-Agent
// header and navigator.userAgent, a "HeadlessChrome" brand in the Sec-CH-UA
// client hints, and navigator.webdriver === true. Some sign-in pages (AWS)
// answer that with "Bad request" / 403. This module is pure: it turns the
// real Browser.getVersion() result into the identity a desktop Chrome of the
// same version would present, which browser-session.ts applies with
// Emulation.setUserAgentOverride before the first navigation. The webdriver
// flag is handled at launch (--disable-blink-features=AutomationControlled).
//
// BROWSER_STEALTH=0 turns the override off; BROWSER_USER_AGENT=<string> sets
// an exact UA (client hints are still derived from the real version).
// ---------------------------------------------------------------------------

export interface BrowserVersionInfo {
  product?: string;
  userAgent?: string;
}

export interface UserAgentBrand {
  brand: string;
  version: string;
}

/** Params for CDP Emulation.setUserAgentOverride. */
export interface UserAgentOverride {
  userAgent: string;
  acceptLanguage: string;
  platform: string;
  userAgentMetadata: {
    brands: UserAgentBrand[];
    fullVersionList: UserAgentBrand[];
    fullVersion: string;
    platform: string;
    platformVersion: string;
    architecture: string;
    bitness: string;
    model: string;
    mobile: boolean;
    wow64: boolean;
  };
}

// Chrome adds the q-weights itself ("en-US,en;q=0.9").
export const ACCEPT_LANGUAGE = "en-US,en";

/** Whether the override should be applied (BROWSER_STEALTH !== "0"). */
export function stealthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.BROWSER_STEALTH !== "0";
}

/** "HeadlessChrome/147.0.0.0" → "Chrome/147.0.0.0"; anything else unchanged. */
export function normalUserAgent(raw: string): string {
  return raw.replace(/HeadlessChrome\//g, "Chrome/");
}

/** Full version from "Chrome/147.0.7727.0" / "HeadlessChrome/…", else from the UA. */
function fullVersionOf(info: BrowserVersionInfo): string | null {
  const re = /(?:Headless)?Chrome\/(\d+(?:\.\d+){0,3})/;
  return re.exec(info.product ?? "")?.[1] ?? re.exec(info.userAgent ?? "")?.[1] ?? null;
}

/** Client-hint architecture for a Node process.arch value. */
function chArchitecture(arch: string): string {
  return arch === "arm" || arch === "arm64" ? "arm" : "x86";
}

/**
 * Build the override for a desktop Linux Chrome of the same version, or null
 * when the version can't be read (the browser then keeps its own identity).
 */
export function buildUserAgentOverride(
  info: BrowserVersionInfo,
  env: NodeJS.ProcessEnv = process.env,
  arch: string = process.arch,
): UserAgentOverride | null {
  const fullVersion = fullVersionOf(info);
  if (!fullVersion) return null;
  const major = fullVersion.split(".")[0];
  const explicit = env.BROWSER_USER_AGENT?.trim();
  const userAgent = explicit || (info.userAgent ? normalUserAgent(info.userAgent) : "");
  if (!userAgent) return null;

  // Same GREASE brand and order current Chrome sends.
  const brands: UserAgentBrand[] = [
    { brand: "Google Chrome", version: major },
    { brand: "Chromium", version: major },
    { brand: "Not_A Brand", version: "24" },
  ];
  const fullVersionList: UserAgentBrand[] = [
    { brand: "Google Chrome", version: fullVersion },
    { brand: "Chromium", version: fullVersion },
    { brand: "Not_A Brand", version: "24.0.0.0" },
  ];
  const is64 = arch === "x64" || arch === "arm64";
  return {
    userAgent,
    acceptLanguage: ACCEPT_LANGUAGE,
    // navigator.platform on desktop Linux Chrome, matching the reduced UA.
    platform: "Linux x86_64",
    userAgentMetadata: {
      brands,
      fullVersionList,
      fullVersion,
      platform: "Linux",
      platformVersion: "",
      architecture: chArchitecture(arch),
      bitness: is64 ? "64" : "32",
      model: "",
      mobile: false,
      wow64: false,
    },
  };
}
