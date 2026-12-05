/**
 * tools/camoufox_env.mjs
 * ======================
 * Shared Camoufox helpers for the signup scripts.
 *
 * Two problems this solves:
 *
 * 1. Timezone spoofing is broken in the pinned 152.0.4 Camoufox build: the
 *    `config.timezone` value reaches the browser but `Date`/`Intl` keep
 *    reporting the host timezone. The 158.0.1 build applies it correctly, so
 *    every launch pins that build and its matching Firefox version.
 *
 * 2. The persona timezone must match the proxy's real exit IP. `resolveProxyTimezone`
 *    asks Oxylabs for the exit geolocation through the proxy itself.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BROWSERS_DIR = path.join(
  process.env.LOCALAPPDATA || "",
  "camoufox", "camoufox", "Cache", "browsers", "official",
);

/** Newest installed Camoufox build that applies timezone spoofing (158.x). */
export function findTimezoneCapableCamoufox() {
  try {
    const dirs = fs.readdirSync(BROWSERS_DIR)
      .filter((d) => /^158\./.test(d))
      .sort()
      .reverse();
    for (const d of dirs) {
      const exe = path.join(BROWSERS_DIR, d, "camoufox.exe");
      if (fs.existsSync(exe)) return { exe, version: d.split("-")[0].split(".")[0] };
    }
  } catch (e) { }
  return null;
}

/** Launch overrides that make timezone spoofing actually work. */
export function camoufoxLaunchOverrides() {
  const envExe = process.env.CAMOUFOX_EXE;
  if (envExe) {
    return { executable_path: envExe, ff_version: process.env.CAMOUFOX_FF_VERSION || "158" };
  }
  const found = findTimezoneCapableCamoufox();
  if (!found) return {};
  return { executable_path: found.exe, ff_version: found.version };
}

/**
 * Resolve the proxy's real exit timezone by asking Oxylabs through the proxy.
 * Returns { tz, region, ip, source } and never throws.
 */
export function resolveProxyTimezone(proxyStr, fallback = { tz: "America/Chicago", region: "US", lang: "en" }) {
  try {
    const clean = String(proxyStr || "").trim().replace(/^https?:\/\//i, "");
    if (clean) {
      const out = execFileSync("curl", [
        "-s", "-m", "15", "-x", `http://${clean}`,
        "https://ip.oxylabs.io/location",
      ], { encoding: "utf-8", timeout: 20000, windowsHide: true });
      const data = JSON.parse(out);
      const providers = data.providers || {};
      const tz = providers.maxmind?.time_zone_identifier
        || providers.dbip?.time_zone_identifier
        || providers.ip2location?.time_zone_identifier
        || "";
      const country = String(providers.maxmind?.country || providers.dbip?.country || "").toUpperCase();
      if (tz) {
        return { tz, region: country || fallback.region, lang: "en", ip: data.ip || "", source: "proxy-geoip" };
      }
    }
  } catch (e) {
    console.warn(`[Timezone] Proxy geo lookup failed (${e.message}); using fallback.`);
  }
  return { ...fallback, ip: "", source: "fallback" };
}
