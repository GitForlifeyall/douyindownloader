#!/usr/bin/env node
/**
 * tools/combo_signup_camoufox.mjs
 * ===============================
 * One browser, one profile, two accounts: Facebook first, then Metricool.
 *
 * This is a thin orchestrator, not a reimplementation. It:
 *   1. resolves the proxy's real exit timezone (through the proxy itself),
 *   2. pins the Camoufox build that actually applies timezone spoofing,
 *   3. runs tools/facebook_signup_camoufox.mjs in combo mode, which performs
 *      the Facebook signup and then calls the Metricool signup flow in the
 *      SAME browser context and profile.
 *
 * Both flows are used exactly as they are; nothing about them is duplicated.
 *
 * Usage:
 *   node tools/combo_signup_camoufox.mjs --account "email|pass|refresh|clientid" --proxy "user:pass@host:port"
 *   node tools/combo_signup_camoufox.mjs --email you@outlook.in --proxy ... --profile-dir output/profiles/you
 *
 * Flags: --account --email --password --proxy --profile-dir --headless --fast
 *        --skip-2fa --skip-page --skip-warmup --timezone
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveProxyTimezone, camoufoxLaunchOverrides } from "./camoufox_env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// node:sqlite (used by camoufox-js for its WebGL database) needs Node 22 with
// --experimental-sqlite. Node 20 falls back to better-sqlite3, which crashes.
const NODE22 = path.join(process.env.LOCALAPPDATA || "", "Programs", "NodeJS", "node22", "node.exe");
const NODE_BIN = fs.existsSync(NODE22) ? NODE22 : process.execPath;

const args = process.argv.slice(2);
const getArg = (name, def = null) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const hasFlag = (name) => args.includes(name);

const proxy = getArg("--proxy");
const account = getArg("--account");
const email = getArg("--email");
const password = getArg("--password");
const profileDir = getArg("--profile-dir");
const explicitTz = getArg("--timezone");

const geo = proxy
  ? resolveProxyTimezone(proxy)
  : { tz: explicitTz || "", region: "", ip: "", source: "none" };

const tz = explicitTz || geo.tz;
console.log("=".repeat(70));
console.log(" COMBO SIGNUP: Facebook -> Metricool (same browser, same profile)");
console.log("=".repeat(70));
console.log(` Proxy:     ${proxy ? proxy.replace(/:[^:@]*@/, ":***@") : "(script default)"}`);
console.log(` Timezone:  ${tz || "(script default)"}${geo.region ? ` (${geo.region})` : ""}${geo.ip ? ` via exit IP ${geo.ip}` : ""}`);
console.log(` Source:    ${explicitTz ? "--timezone flag" : geo.source}`);
console.log("=".repeat(70) + "\n");

const env = { ...process.env };
if (tz) env.CAMOUFOX_TIMEZONE = tz;
if (geo.region) env.CAMOUFOX_REGION = geo.region;

const overrides = camoufoxLaunchOverrides();
if (overrides.executable_path) {
  env.CAMOUFOX_EXE = overrides.executable_path;
  env.CAMOUFOX_FF_VERSION = overrides.ff_version;
  console.log(`[Combo] Camoufox build: ${overrides.executable_path} (ff ${overrides.ff_version})`);
} else {
  console.warn("[Combo] No timezone-capable Camoufox build found; timezone spoofing may not apply.");
}

const cmd = [
  NODE_BIN,
  "--experimental-sqlite",
  path.join(__dirname, "facebook_signup_camoufox.mjs"),
  "--combo",
];

if (account) cmd.push("--account", account);
if (email) cmd.push("--email", email);
if (password) cmd.push("--password", password);
if (proxy) cmd.push("--proxy", proxy);
if (profileDir) cmd.push("--profile-dir", profileDir);
if (hasFlag("--headless")) cmd.push("--headless");
if (hasFlag("--fast")) cmd.push("--fast");
for (const flag of ["--skip-2fa", "--skip-page", "--skip-warmup"]) {
  if (hasFlag(flag)) cmd.push(flag);
}

console.log(`[Combo] Launching: node ${path.relative(ROOT, cmd[2])} --combo ...\n`);

if (hasFlag("--dry-run")) {
  console.log("[Combo] --dry-run: command not executed.");
  console.log(cmd.join(" "));
  process.exit(0);
}

const child = spawn(cmd[0], cmd.slice(1), { cwd: ROOT, stdio: "inherit", env });
child.on("error", (err) => {
  console.error(`[Combo] Failed to start: ${err.message}`);
  process.exit(1);
});
child.on("close", (code) => process.exit(code ?? 0));
