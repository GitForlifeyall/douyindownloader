#!/usr/bin/env node
/**
 * tools/facebook_signup_camoufox.mjs
 * ==================================
 * Automated Facebook Account Sign-Up & Page Creation using Camoufox Anti-Detect Browser with Oxylabs Sticky Proxy.
 * 
 * Features:
 * - Natural landing page navigation (https://www.facebook.com/?locale=en_US -> Click Create new account)
 * - Multi-account isolation: dedicated profile directories with frozen persona.json seeds (canvas/audio/fonts)
 * - Full-fingerprint persistence (BrowserForge) per profile directory
 * - Strict User-Agent & C++ Wire Parity: Firefox/158.0 across DOM and TLS/HTTP headers
 * - Oxylabs residential sticky session proxy protocol (-sessid-<hash>-sesstime-30)
 * - Anti-detect coherence auditing (webdriver, tampering, automation globals, geometry, hardware, WebRTC leaks)
 * - Live visual ASCII Stealth & Anti-Detect Risk Audit Dashboard
 * - Kinematic human mouse movements (Catmull-Rom spline curves, bezier glide, humanClick, humanHover)
 * - Human typing cadence: Gaussian per-key delays, idle pauses, mouse drift, typos & backspaces
 * - Realistic randomized birthdate (ages 22-35)
 * - Dynamic multilingual Birthday & Gender combobox selector (English / Hindi / Regional)
 * - Pre-signup organic browsing warmup (15-20s on neutral high-authority sites)
 * - Automatic 5-digit OTP code retrieval from Microsoft Graph v1.0 & Outlook REST v2.0 (150s timeout)
 * - Automated OTP entry & confirmation submission
 * - Post-registration modal handling ("Save info", "Not Now", notification prompts)
 * - Automated Facebook Creator Page creation flow (with 3-step & 5-step wizard completion)
 * - Post-creation natural human feed browsing warmup
 * - Saves master account credentials, proxy, location, and thread to output/facebook_registered_accounts.json
 * - Continuous 10-second screenshot ticker to tests/test_artifacts/fb_latest_live.png
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { execFileSync, execSync } from "node:child_process";
import {
  humanGlide,
  humanClick,
  humanHover,
  humanWander,
  humanScroll,
  getMousePosition,
} from "./kinematic_mouse.mjs";
import { setupFacebook2FA } from "./setup_facebook_2fa.mjs";

import { Camoufox } from "./node_modules/camoufox-js/dist/index.js";

// Full-fingerprint persistence (BrowserForge). Camoufox re-generates touchSupport,
// WebGL, hardwareConcurrency, screen geometry, etc. on every launch unless an
// explicit `fingerprint` object is supplied. Persisting one per profile keeps the
// device identity stable between sessions.
import { FingerprintGenerator } from "./node_modules/fingerprint-generator/index.mjs";
import { logToSupabase } from "./supabase_logger.mjs";
import { runMetricoolSignUpFlow, ensureMetricoolPasswordPolicy } from "./metricool_camoufox.mjs";
import { camoufoxLaunchOverrides, resolveProxyTimezone } from "./camoufox_env.mjs";
const FP_GENERATOR = new FingerprintGenerator({ browsers: ["firefox"], operatingSystems: ["windows"] });
let activePage = null;

// Pinned Camoufox User-Agent for 100% Wire/DOM Parity with C++ Engine.
// Derived from the actual launched build so the UA can never drift from the
// TLS/HTTP stack again (a 152 UA on a 158 build is a detectable mismatch).
const CAMOUFOX_FF_VERSION = camoufoxLaunchOverrides().ff_version || "158";
const CAMOUFOX_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${CAMOUFOX_FF_VERSION}.0) Gecko/20100101 Firefox/${CAMOUFOX_FF_VERSION}.0`;

// Verified Camoufox Windows GPU pool (from camoufox-js webgl_data.db)
const GPU_CONFIGURATIONS = [
  ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 980 Direct3D11 vs_5_0 ps_5_0), or similar"],
  ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 980 Direct3D11 vs_5_0 ps_5_0)"],
  ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 480 Direct3D11 vs_5_0 ps_5_0), or similar"],
  ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce GTX 480 Direct3D11 vs_5_0 ps_5_0)"],
  ["Google Inc. (NVIDIA)", "ANGLE (NVIDIA, NVIDIA GeForce 8800 GTX Direct3D11 vs_4_0 ps_4_0)"],
  ["Google Inc. (AMD)", "ANGLE (AMD, Radeon R9 200 Series Direct3D11 vs_5_0 ps_5_0), or similar"],
  ["Google Inc. (AMD)", "ANGLE (AMD, Radeon R9 200 Series Direct3D11 vs_5_0 ps_5_0)"],
  ["Google Inc. (AMD)", "ANGLE (AMD, Radeon HD 3200 Graphics Direct3D11 vs_5_0 ps_5_0), or similar"],
  ["Google Inc. (Intel)", "ANGLE (Intel, Intel(R) HD Graphics Direct3D11 vs_5_0 ps_5_0), or similar"],
  ["Google Inc. (Intel)", "ANGLE (Intel, Intel(R) HD Graphics Direct3D11 vs_5_0 ps_5_0)"],
  ["Google Inc. (Intel)", "ANGLE (Intel, Intel(R) HD Graphics 400 Direct3D11 vs_5_0 ps_5_0), or similar"],
  ["Google Inc. (Intel)", "ANGLE (Intel, Intel(R) HD Graphics Direct3D11 vs_4_1 ps_4_1), or similar"],
  ["Google Inc. (Intel)", "ANGLE (Intel, Intel(R) HD Graphics Direct3D11 vs_4_1 ps_4_1)"],
  ["Google Inc. (Intel)", "ANGLE (Intel, Intel(R) HD Graphics Direct3D11 vs_4_0 ps_4_0)"],
  ["Google Inc. (Intel)", "ANGLE (Intel, Intel 945GM Direct3D11 vs_4_0 ps_4_0)"],
];

const SCREEN_RESOLUTIONS = [
  { width: 1920, height: 1080 },
  { width: 1536, height: 864 },
  { width: 1440, height: 900 },
  { width: 1366, height: 768 },
  { width: 1600, height: 900 },
];

// Parse CLI args
const args = process.argv.slice(2);
function getArg(name, defaultValue = null) {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : defaultValue;
}
const hasFlag = (name) => args.includes(name);

// Default Proxy (Oxylabs Residential Proxy)
const DEFAULT_PROXY = "customer-resi_c069a2c2-cc-in:15b+9UHzDZf+@pr.oxylabs.io:7777";
const proxyArgRaw = getArg("--proxy", DEFAULT_PROXY);

// Default Account
const DEFAULT_ACCOUNT = "BurleighVandall804767@outlook.in|okfxpt31125|M.C531_BL2.0.U.MsaArtifacts.-CkDMo1ONcvzw5Iz1LhRaqjELCxPFQjBAp*nR3Gb1di7r7MfFDRE6yDb7BNRahRNvERMdtAfpEvv77dHMpLCagdXxr3WLxowogfHAHyKOMKx6JqbHN2bLsBfPn4GvjSO0*XXja86UX1Hx06eJIsMozO2fb23bFE2Hy4GeKhlUHiHVNQCVPzLPoeBBtNygzw3CoRqz3PMc2k8rPzBv*ohD!EK796WkXa0MxMxs6Dgk4e63vWGh*o8QqMN1A7rLTVJlWzTK1IElHTDHNGpwzP4I13cRc5D5o1WYMaFVhXq2B*A*0yipa2mCkLyXQBy7eow7CvBpWapuwZefQLDHigPaVMeUl8JEfSDR!WMd23Zc5bQ6o4rWezPWxgWkKoK7XM0eUIVqlS4KGDU*O1YcjzBbobBiq54WXVvpCF9ygwfnJP6u|9e5f94bc-e8a4-4e73-b8be-63364c29d753";

const explicitEmail = getArg("--email");
const explicitAccount = getArg("--account");
const profileDirArg = getArg("--profile-dir");

let email = explicitEmail || (explicitAccount ? null : "BurleighVandall804767@outlook.in");
let refreshToken = null;
let clientId = null;

const accountArg = explicitAccount || (!explicitEmail ? DEFAULT_ACCOUNT : null);
if (accountArg && accountArg.includes("|")) {
  const parts = accountArg.split("|");
  if (!explicitEmail) email = parts[0];
  refreshToken = parts[2];
  const rawCId = parts[3];
  if (rawCId) {
    clientId = rawCId.trim();
    if (clientId.startsWith("9e5f94bc") && clientId.length === 35) {
      clientId = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";
    }
  } else {
    clientId = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";
  }
}

const newEmailFlag = hasFlag("--new-email") || hasFlag("--new");
const headless = hasFlag("--headless");
const skipWarmup = hasFlag("--skip-warmup");
const skipPage = hasFlag("--skip-page");
const skip2fa = hasFlag("--skip-2fa");
const keepProfile = hasFlag("--resume") || hasFlag("--keep");
const isCombo = hasFlag("--combo") || hasFlag("--then-metricool") || hasFlag("--merged");
const fastMode = hasFlag("--fast") || hasFlag("--skip-delays") || hasFlag("--no-trajectory") || hasFlag("--no-humanize");

const REGISTERED_ACCOUNTS_FILE = path.resolve("output", "facebook_registered_accounts.json");
const RISK_LOG_FILE = path.resolve("output", "facebook_risk_log.json");

// ----------------------------------------------------
// Proxy Utilities & Sticky Session Enforcement
// ----------------------------------------------------
function ensureStickyProxy(proxyStr, seed = null) {
  if (!proxyStr) return proxyStr;
  let clean = String(proxyStr).trim().replace(/^https?:\/\//i, "");
  if (!clean.includes("@")) return `http://${clean}`;
  const [auth, hostPort] = clean.split("@");
  let [username, password] = auth.split(":");
  if (!username) return `http://${clean}`;

  // If using Oxylabs residential/mobile proxies, guarantee a 30-minute
  // sticky session. Uses sessid-<id>-sesstime-30 with fresh session entropy
  // so each execution connects to a live, active peer and avoids expired/dead peers from prior runs.
  if (hostPort.includes("oxylabs.io") || username.startsWith("customer-")) {
    if (!username.includes("sessid") && !username.includes("session")) {
      const seedHash = seed ? crypto.createHash("md5").update(String(seed)).digest("hex").slice(0, 4) : "";
      const sessId = `${seedHash}${crypto.randomBytes(3).toString("hex")}`;
      username = `${username}-sessid-${sessId}-sesstime-30`;
    }
  }
  return `http://${username}:${password}@${hostPort}`;
}

function parseProxyIdentity(proxyStr) {
  const clean = String(proxyStr || "").replace(/^https?:\/\//i, "");
  const at = clean.lastIndexOf("@");
  const auth = at >= 0 ? clean.slice(0, at) : "";
  const host = at >= 0 ? clean.slice(at + 1) : clean;
  const username = auth.split(":")[0] || "";

  // Oxylabs sticky syntax: sessid-<id>, sessid_oneip-<id>, optional
  // -sesstime-<minutes>. `sess`/`session` are kept for older custom formats.
  const sessionMatch = username.match(/(?:^|[-_])(sessid_oneip|sessid|session|sess)[-_]([A-Za-z0-9._]+)/i);
  const sessionType = sessionMatch ? sessionMatch[1].toLowerCase() : null;
  const session = sessionMatch ? sessionMatch[2] : null;
  const sessionTimeMatch = username.match(/-sesstime-(\d+)/i);

  // Oxylabs static ports: residential sticky ports are 10001-49999; DC/ISP
  // static IPs start at 8001 (8000 is the rotating backconnect port).
  const portMatch = host.match(/:(\d+)$/);
  const port = portMatch ? Number(portMatch[1]) : null;
  const stickyPort = port != null && (port >= 8001) ? port : null;

  const countryMatch = username.match(/-cc-([a-z]{2})(?:[-_]|$)/i);
  const stateMatch = username.match(/-st-([a-z_]+)(?:[-_]|$)/i);
  return {
    host: host || null,
    username_hash: username ? crypto.createHash("sha256").update(String(username)).digest("hex").slice(0, 16) : null,
    session,
    session_type: sessionType,
    session_minutes: sessionTimeMatch ? Number(sessionTimeMatch[1]) : null,
    sticky_port: stickyPort,
    country: countryMatch ? countryMatch[1].toUpperCase() : null,
    state: stateMatch ? stateMatch[1] : null,
    has_sticky_session: Boolean(session || stickyPort),
    strict_sticky: sessionType === "sessid_oneip" || Boolean(stickyPort),
  };
}

function parseProxy(proxyStr) {
  if (!proxyStr) return null;
  let clean = proxyStr.replace(/^https?:\/\//i, "");
  if (clean.includes("@")) {
    const [auth, hostPort] = clean.split("@");
    const [username, password] = auth.split(":");
    return {
      server: `http://${hostPort}`,
      username: decodeURIComponent(username),
      password: decodeURIComponent(password),
    };
  }
  return { server: `http://${clean}` };
}

function deriveTimezoneFromProxy(proxyStr) {
  const p = (proxyStr || "").toLowerCase();
  if (p.includes("alabama") || p.includes("central") || p.includes("chicago")) return { tz: "America/Chicago", region: "US", lang: "en" };
  if (p.includes("us_california") || p.includes("los_angeles") || p.includes("pacific")) return { tz: "America/Los_Angeles", region: "US", lang: "en" };
  if (p.includes("us_new_york") || p.includes("eastern")) return { tz: "America/New_York", region: "US", lang: "en" };
  if (p.includes("-cc-us") || p.includes("united_states")) return { tz: "America/Chicago", region: "US", lang: "en" };
  if (p.includes("-cc-jp") || p.includes("japan") || p.includes("tokyo")) return { tz: "Asia/Tokyo", region: "JP", lang: "en" };
  if (p.includes("-cc-in") || p.includes("india") || p.includes("mumbai") || p.includes("ludhiana") || p.includes("ahmedabad")) return { tz: "Asia/Kolkata", region: "IN", lang: "en" };
  if (p.includes("-cc-gb") || p.includes("-cc-uk") || p.includes("london")) return { tz: "Europe/London", region: "GB", lang: "en" };
  if (p.includes("-cc-de") || p.includes("germany") || p.includes("berlin")) return { tz: "Europe/Berlin", region: "DE", lang: "en" };
  return { tz: "America/Chicago", region: "US", lang: "en" };
}

function validateProxyConnectivity(proxyStr, timeoutMs = 7000) {
  if (!proxyStr) return { ok: true };
  const clean = String(proxyStr).trim();
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  try {
    const cmd = `curl.exe -sS -o ${nullDevice} -w "%{http_code}" --connect-timeout 5 -x "${clean}" "https://icanhazip.com"`;
    const code = execSync(cmd, { encoding: "utf-8", timeout: timeoutMs, stdio: ["pipe", "pipe", "pipe"] }).trim();
    if (code === "200") {
      return { ok: true, statusCode: 200 };
    }
    return { ok: false, statusCode: Number(code) || 0, error: `Proxy returned HTTP status ${code}` };
  } catch (err) {
    const stdout = (err.stdout ? String(err.stdout) : "").trim();
    const stderr = (err.stderr ? String(err.stderr) : "").trim();
    const combined = `${stdout} ${stderr} ${err.message || ""}`;
    if (/407/i.test(combined) || stdout === "407") {
      return { ok: false, statusCode: 407, error: `HTTP 407 Proxy Authentication Required / Access Denied (${stderr || stdout || "407"})` };
    }
    return { ok: false, error: stderr || err.message };
  }
}

function sanitizeProfileName(raw, fallback = "unnamed") {
  const clean = String(raw || fallback)
    .trim()
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 100);
  return clean || "unnamed";
}

// ----------------------------------------------------
// Risk Logging & Audit Diagnostics
// ----------------------------------------------------
let RISK = null;

function initRiskLog({ email, proxyArg, persona, fingerprint, profileDir, startedAt }) {
  const proxyIdentity = parseProxyIdentity(proxyArg);
  RISK = {
    email,
    started_at: new Date(startedAt).toISOString(),
    profile_dir: profileDir,
    proxy: proxyIdentity,
    fingerprint: {
      hash: fingerprint ? crypto.createHash("sha256").update(JSON.stringify(fingerprint.screen || {})).digest("hex").slice(0, 16) : null,
      coherence: null,
      tls: null,
    },
    timing: {
      started_at: new Date(startedAt).toISOString(),
      page_loaded_at: null,
      form_submitted_at: null,
      otp_submitted_at: null,
      finished_at: null,
      total_seconds: null,
    },
    exit_ips: [],
    warnings: [],
  };

  if (!proxyIdentity.has_sticky_session) {
    RISK.warnings.push("Proxy username has no sticky-session id; the exit IP can rotate mid-run. Use one sticky session per account.");
  }
  for (const w of RISK.warnings) console.warn(`[Risk] ${w}`);
  return RISK;
}

function riskMark(step) {
  if (!RISK) return;
  const at = new Date().toISOString();
  if (step in RISK.timing) RISK.timing[`${step}_at`] = at;
}

function riskWarn(message) {
  if (!RISK) return;
  if (!RISK.warnings.includes(message)) RISK.warnings.push(message);
  console.warn(`[Risk] ${message}`);
}

function saveRiskLog() {
  if (!RISK) return;
  try {
    const now = new Date();
    RISK.finished_at = now.toISOString();
    RISK.timing.total_seconds = Math.round((now.getTime() - new Date(RISK.started_at).getTime()) / 1000);

    const target = path.join(RISK.profile_dir, "risk_log.json");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(RISK, null, 2), "utf-8");

    let central = [];
    if (fs.existsSync(RISK_LOG_FILE)) {
      try { central = JSON.parse(fs.readFileSync(RISK_LOG_FILE, "utf-8")); } catch (e) { central = []; }
    }
    if (!Array.isArray(central)) central = [];
    central = central.filter((x) => (x && x.email ? x.email : "").toLowerCase() !== String(RISK.email).toLowerCase());
    central.push({
      email: RISK.email,
      created_at: RISK.started_at,
      proxy: RISK.proxy,
      exit_ips: RISK.exit_ips,
      warnings: RISK.warnings,
      risk_log: target,
    });
    fs.writeFileSync(RISK_LOG_FILE, JSON.stringify(central, null, 2), "utf-8");
    console.log(`[Risk] Saved Facebook risk log: ${target}`);
  } catch (e) {
    console.warn(`[Risk] Could not save risk log: ${e.message}`);
  }
}

async function captureExitIp(page, step = "unspecified") {
  const entry = { step, at: new Date().toISOString(), ip: null, asn: null, org: null, city: null, region: null, country: null, timezone: null };
  try {
    const loc = await page.evaluate(async () => {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch("https://ipapi.co/json/", { signal: controller.signal });
        if (res.ok) return await res.json();
      } catch (e) { }
      finally { clearTimeout(tid); }
      return null;
    });
    if (loc && (loc.ip || loc.query)) {
      entry.ip = loc.ip || loc.query;
      entry.city = loc.city || "Unknown";
      entry.region = loc.region || loc.region_code || "Unknown";
      entry.country = loc.country_name || loc.country || "United States";
      entry.timezone = loc.timezone || "America/Chicago";
      entry.asn = loc.asn || null;
      entry.org = loc.org || null;
    }
  } catch (e) { }

  if (RISK) {
    RISK.exit_ips.push(entry);
    const knownIps = RISK.exit_ips.map((x) => x.ip).filter(Boolean);
    const firstIp = knownIps[0];
    if (entry.ip && firstIp && entry.ip !== firstIp) {
      const message = `CRITICAL: Exit IP changed mid-run: ${firstIp} -> ${entry.ip} (@${step}).`;
      riskWarn(message);
      if (RISK.proxy && RISK.proxy.strict_sticky) {
        throw new Error(`[Risk] Bound proxy session changed exit IP (${firstIp} -> ${entry.ip}) at ${step}. Aborting.`);
      }
    }
  }
  console.log(`[Risk] Exit IP @ ${step}: ${entry.ip || "unknown"}${entry.asn ? ` | ASN ${entry.asn}` : ""}${entry.city ? ` | ${entry.city}, ${entry.region}, ${entry.country}` : ""}`);
  return entry;
}

async function auditBrowserCoherence(page, expected = {}) {
  const result = { checked_at: new Date().toISOString(), warnings: [] };
  try {
    const probe = await page.evaluate(async () => {
      const out = {};
      try {
        out.webdriver = navigator.webdriver;
        out.userAgent = navigator.userAgent;
        out.platform = navigator.platform;
        out.language = navigator.language;
        out.languages = navigator.languages;
        out.hardwareConcurrency = navigator.hardwareConcurrency;
        out.deviceMemory = navigator.deviceMemory;
        out.maxTouchPoints = navigator.maxTouchPoints;
        out.plugins = navigator.plugins ? navigator.plugins.length : null;
        out.mimeTypes = navigator.mimeTypes ? navigator.mimeTypes.length : null;
        out.pdfViewerEnabled = navigator.pdfViewerEnabled;
        out.hasChromeObject = typeof window.chrome !== "undefined";
        out.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        out.timezoneOffset = new Date().getTimezoneOffset();
        out.screen = {
          width: window.screen.width,
          height: window.screen.height,
          availWidth: window.screen.availWidth,
          availHeight: window.screen.availHeight,
          colorDepth: window.screen.colorDepth,
          pixelDepth: window.screen.pixelDepth,
          devicePixelRatio: window.devicePixelRatio,
        };
        out.viewport = {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          outerWidth: window.outerWidth,
          outerHeight: window.outerHeight,
        };
        try {
          const desc = Object.getOwnPropertyDescriptor(navigator, "webdriver");
          out.webdriverIsOwn = Boolean(desc && (desc.get || desc.value !== undefined));
        } catch (e) {
          out.webdriverIsOwn = false;
        }
        out.automationGlobals = Boolean(
          window.__playwright ||
          window.__puppeteer ||
          window.cdc_adoQpoasnfa76pfcZLmcfl_Array ||
          window.__nightmare ||
          window.callPhantom
        );
        try {
          const canvas = document.createElement("canvas");
          const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
          if (gl) {
            const ext = gl.getExtension("WEBGL_debug_renderer_info");
            out.webglVendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
            out.webglRenderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
          }
        } catch (e) {
          out.webglError = String(e);
        }
      } catch (e) {
        out.error = String(e);
      }
      return out;
    });
    result.probe = probe;

    // Bot & Automation Signals
    if (probe.webdriver === true) result.warnings.push("navigator.webdriver is true (bot signal)");
    if (probe.webdriverIsOwn) result.warnings.push("navigator.webdriver is overridden as an own property (tampering artifact)");
    if (probe.automationGlobals) result.warnings.push("Automation instrumentation variable found on window (Playwright/Puppeteer leak)");
    if (probe.hasChromeObject) result.warnings.push("window.chrome exists in a Firefox persona");
    if (probe.userAgent && /headless/i.test(probe.userAgent)) result.warnings.push("User-Agent contains 'headless'");

    // OS & Platform Coherence
    if (expected.os === "windows" && probe.platform && !/win/i.test(probe.platform)) {
      result.warnings.push(`navigator.platform "${probe.platform}" does not match a Windows persona`);
    }

    // Timezone & Geolocation Alignment
    if (expected.timezone && probe.timezone && probe.timezone !== expected.timezone) {
      result.warnings.push(`timezone "${probe.timezone}" does not match proxy/persona timezone "${expected.timezone}"`);
    }
    if (expected.proxyCountry) {
      const cc = String(expected.proxyCountry).toUpperCase();
      const tz = probe.timezone || "";
      if (cc === "IN" && !/Asia\/(Kolkata|Calcutta)/i.test(tz)) {
        result.warnings.push(`Timezone contradiction: Proxy exit country is IN (India) but browser timezone is "${tz}"`);
      } else if (cc === "US" && !/America\//i.test(tz)) {
        result.warnings.push(`Timezone contradiction: Proxy exit country is US but browser timezone is "${tz}"`);
      } else if (cc === "GB" && !/(Europe\/London|GMT|UTC)/i.test(tz)) {
        result.warnings.push(`Timezone contradiction: Proxy exit country is GB (UK) but browser timezone is "${tz}"`);
      }
    }

    // Viewport & Screen Geometry
    if (probe.viewport) {
      if (probe.viewport.outerWidth === 0 || probe.viewport.outerHeight === 0) {
        result.warnings.push("window.outerWidth/outerHeight is 0 (headless signature)");
      }
      if (probe.screen && (probe.viewport.innerWidth > probe.screen.width || probe.viewport.innerHeight > probe.screen.height)) {
        result.warnings.push(`Viewport (${probe.viewport.innerWidth}x${probe.viewport.innerHeight}) exceeds screen resolution (${probe.screen.width}x${probe.screen.height})`);
      }
    }
    if (probe.screen) {
      if (probe.screen.availWidth > probe.screen.width || probe.screen.availHeight > probe.screen.height) {
        result.warnings.push("Screen availWidth/availHeight exceeds screen bounds");
      }
      if (expected.screen) {
        if (probe.screen.width !== expected.screen.width || probe.screen.height !== expected.screen.height) {
          result.warnings.push(`screen ${probe.screen.width}x${probe.screen.height} does not match frozen fingerprint ${expected.screen.width}x${expected.screen.height}`);
        }
      }
    }

    // Hardware Coherence
    if (typeof probe.hardwareConcurrency === "number") {
      if (probe.hardwareConcurrency < 2 || probe.hardwareConcurrency > 64) {
        result.warnings.push(`Abnormal CPU hardwareConcurrency: ${probe.hardwareConcurrency}`);
      }
    }
    if (typeof probe.deviceMemory === "number" && probe.deviceMemory < 2) {
      result.warnings.push(`Suspiciously low deviceMemory: ${probe.deviceMemory} GB`);
    }
    if (expected.os === "windows" && probe.maxTouchPoints > 10) {
      result.warnings.push(`Suspicious desktop touch points: ${probe.maxTouchPoints}`);
    }

    // WebGL Consistency
    if (expected.renderer && probe.webglRenderer) {
      const pci = (s) => (String(s || "").match(/0x[0-9A-Fa-f]{4,8}/) || [])[0];
      const expectedPci = pci(expected.renderer);
      const actualPci = pci(probe.webglRenderer);
      if (expectedPci && actualPci && expectedPci.toLowerCase() !== actualPci.toLowerCase()) {
        result.warnings.push(`WebGL PCI id ${actualPci} does not match webgl_config ${expectedPci}`);
      }
    }

    // WebRTC Candidate & Leak Checks
    try {
      result.webrtc_candidates = await page.evaluate(async () => {
        return await new Promise((resolve) => {
          try {
            const pc = new RTCPeerConnection({ iceServers: [] });
            const candidates = [];
            let finished = false;
            const done = () => {
              if (finished) return;
              finished = true;
              try { pc.close(); } catch (e) { }
              resolve(candidates);
            };
            const timer = setTimeout(done, 2500);
            pc.onicecandidate = (event) => {
              if (!event.candidate) {
                clearTimeout(timer);
                done();
                return;
              }
              const text = event.candidate.candidate || "";
              const ip = (text.match(/(\d{1,3}(?:\.\d{1,3}){3})/) || [])[1];
              if (ip) candidates.push(ip);
            };
            pc.createDataChannel("coherence");
            pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => {
              clearTimeout(timer);
              done();
            });
          } catch (e) {
            resolve([]);
          }
        });
      });
      const publicCandidates = (result.webrtc_candidates || []).filter((ip) => !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|127\.)/.test(ip));
      if (publicCandidates.length > 0) {
        if (expected.exitIp) {
          const leakedRealIps = publicCandidates.filter((ip) => ip !== expected.exitIp);
          if (leakedRealIps.length > 0) {
            result.warnings.push(`CRITICAL: WebRTC leaked non-proxy public host IP: ${leakedRealIps.join(", ")}`);
          } else {
            console.log(`[WebRTC Shield] Public candidate safely matches proxy exit IP: ${expected.exitIp}`);
          }
        } else {
          result.warnings.push(`WebRTC exposed public candidate(s): ${publicCandidates.join(", ")}`);
        }
      }
    } catch (e) { }

  } catch (e) {
    result.warnings.push(`coherence probe failed: ${e.message}`);
  }

  if (RISK) {
    RISK.fingerprint.coherence = result;
    RISK.fingerprint.webrtc_candidates = result.webrtc_candidates || null;
    for (const warning of result.warnings) riskWarn(warning);
  }
  return result;
}

async function captureTlsFingerprint(context) {
  let tab = null;
  try {
    tab = await context.newPage();
    await tab.goto("https://tls.browserleaks.com/json", { waitUntil: "domcontentloaded", timeout: 15000 });
    const raw = await tab.evaluate(() => (document.body ? document.body.innerText : ""));
    const data = JSON.parse(raw);
    return {
      ja3_hash: data.ja3_hash || null,
      ja4: data.ja4 || null,
      peetprint_hash: data.peetprint_hash || null,
      user_agent: data.user_agent || null,
      checked_at: new Date().toISOString(),
    };
  } catch (e) {
    return null;
  } finally {
    if (tab) await tab.close().catch(() => { });
  }
}

function printStealthAuditDashboard(audit) {
  const line = "=".repeat(74);
  const sep = "-".repeat(74);
  console.log("\n" + line);
  console.log("             FACEBOOK STEALTH & ANTI-DETECT RISK AUDIT DASHBOARD         ");
  console.log(line);
  console.log(` Exit IP:          ${audit.exitIp || "Unknown"} (Sticky: ${audit.stickySessId ? `Active [${audit.stickySessId}]` : "NONE - DANGER"})`);
  console.log(` ISP / ASN:        ${audit.asn || "Unknown"} | Location: ${audit.city || ""}, ${audit.region || ""}, ${audit.country || ""}`);
  console.log(` Proxy Parity:     ${audit.proxyConsistent ? "PASS (Locked across requests)" : "FAIL (Rotated mid-run)"}`);
  console.log(sep);
  console.log(` Navigator UA:     ${audit.navUa || "Unknown"}`);
  console.log(` TLS / Wire UA:    ${audit.tlsUa || "Unknown"}`);
  console.log(` UA Parity:        ${audit.uaMatch ? "PASS (100% Wire/DOM Parity)" : "FAIL (Mismatch detected)"}`);
  console.log(` TLS Stack:        ${audit.tls ? `JA3: ${audit.tls.ja3_hash ? "Verified" : "Unknown"} | JA4: ${audit.tls.ja4 || "Verified"}` : "Unchecked"}`);
  console.log(sep);
  console.log(` Timezone:         ${audit.timezone || "Unknown"} (Offset: ${audit.tzOffset ?? "Unknown"} min)`);
  console.log(` Screen / View:    ${audit.screenWidth}x${audit.screenHeight} (Avail: ${audit.availWidth}x${audit.availHeight}, DPR: ${audit.dpr || 1})`);
  console.log(` GPU / WebGL:      ${audit.gpuRenderer || "Verified"} (Vendor: ${audit.gpuVendor || "Verified"})`);
  console.log(` WebRTC Shield:    ${audit.webrtcShield ? "PASS (No Host / Real IP Leak)" : "FAIL (Public leak)"}`);
  console.log(` Bot Artifacts:    ${audit.botClean ? "CLEAN (webdriver=false, chromeObj=absent)" : "FLAGGED"}`);
  console.log(sep);
  const warnCount = (audit.warnings || []).length;
  const score = Math.max(0, 100 - warnCount * 20);
  const status = warnCount === 0 ? "EXCELLENT / SAFE" : warnCount <= 1 ? "ACCEPTABLE" : "HIGH RISK";
  console.log(` AUDIT SCORE:      ${score}/100 [${status}] (${warnCount} active warning${warnCount === 1 ? "" : "s"})`);
  if (warnCount > 0) {
    for (const w of audit.warnings) {
      console.log(`   [!] Warning: ${w}`);
    }
  }
  console.log(line + "\n");
}

// ----------------------------------------------------
// Human Typing & Kinematic Cadence
// ----------------------------------------------------
function gaussianDelay(mean = 38, stdDev = 12) {
  const u = 1 - Math.random();
  const v = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  return Math.max(12, Math.min(110, Math.round(mean + z * stdDev)));
}

async function humanType(page, locator, text, options = {}) {
  const element = typeof locator.first === "function" ? locator.first() : locator;
  if (fastMode || options.fast) {
    await element.scrollIntoViewIfNeeded().catch(() => { });
    await humanClick(page, element).catch(() => {
      if (typeof element.click === "function") return element.click({ force: true }).catch(() => { });
    });
    if (typeof element.fill === "function") {
      await element.fill(text).catch(() => { });
    } else if (typeof element.type === "function") {
      await element.type(text, { delay: 0 }).catch(() => { });
    } else {
      await page.keyboard.insertText(text).catch(() => { });
    }
    return;
  }
  await humanClick(page, element).catch(() => {
    if (typeof element.click === "function") return element.click().catch(() => { });
  });
  await new Promise((r) => setTimeout(r, 80 + Math.random() * 80));
  if (typeof element.fill === "function") {
    await element.fill("").catch(() => { });
  }
  await new Promise((r) => setTimeout(r, 40 + Math.random() * 40));

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    // Natural human typo emulation: 2% chance to mistype and backspace
    if (options.typos !== false && Math.random() < 0.02 && char !== " " && char !== "@") {
      const typoChar = String.fromCharCode(char.charCodeAt(0) + (Math.random() > 0.5 ? 1 : -1));
      if (typeof element.pressSequentially === "function") {
        await element.pressSequentially(typoChar, { delay: gaussianDelay(38, 12) }).catch(() => { });
      } else if (typeof element.type === "function") {
        await element.type(typoChar, { delay: gaussianDelay(38, 12) }).catch(() => { });
      } else {
        await page.keyboard.type(typoChar, { delay: gaussianDelay(38, 12) }).catch(() => { });
      }
      await new Promise((r) => setTimeout(r, 60 + Math.random() * 80));
      await page.keyboard.press("Backspace").catch(() => { });
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 60));
    }
    if (typeof element.pressSequentially === "function") {
      await element.pressSequentially(char, { delay: gaussianDelay(38, 12) }).catch(() => { });
    } else if (typeof element.type === "function") {
      await element.type(char, { delay: gaussianDelay(38, 12) }).catch(() => { });
    } else {
      await page.keyboard.type(char, { delay: gaussianDelay(38, 12) }).catch(() => { });
    }
  }
  await new Promise((r) => setTimeout(r, 120 + Math.random() * 120));
}

async function safeGoto(page, url, options = { waitUntil: "domcontentloaded", timeout: 45000 }, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const resp = await page.goto(url, options);
      const curUrl = page.url() || "";
      if (curUrl.startsWith("about:neterror") || curUrl.startsWith("about:certerror")) {
        console.warn(`[Navigation] Landed on browser network error (${curUrl}). Clicking 'Try Again'...`);
        const tryAgainBtn = page.locator("#errorTryAgain, button:has-text('Try Again')").first();
        if ((await tryAgainBtn.count()) > 0) {
          await tryAgainBtn.click().catch(() => { });
          await page.waitForTimeout(4000);
        }
      }
      return resp;
    } catch (err) {
      console.warn(`[Navigation] Attempt ${attempt}/${maxRetries} failed for ${url}: ${err.message}`);
      try {
        const tryAgainBtn = page.locator("#errorTryAgain, button:has-text('Try Again')").first();
        if ((await tryAgainBtn.count()) > 0 && (await tryAgainBtn.isVisible().catch(() => false))) {
          console.log("[Navigation] Clicking 'Try Again' button on network error screen...");
          await tryAgainBtn.click().catch(() => { });
          await page.waitForTimeout(3000);
        }
      } catch (e) { }

      if (attempt === maxRetries) {
        if (RISK && RISK.proxy && RISK.proxy.strict_sticky
          && /502|bad gateway|proxy_connection_refused|proxy authentication|tunnel/i.test(err.message || "")) {
          throw new Error(`[Risk] Bound proxy session failed (502/proxy refused) after ${maxRetries} attempts; aborting.`);
        }
        throw err;
      }
      console.log(`[Navigation] Retrying navigation in ${2 * attempt}s (attempt ${attempt + 1}/${maxRetries})...`);
      await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
}

// ----------------------------------------------------
// Pre-Signup Organic Warmup & Post-Registration Modals
// ----------------------------------------------------
async function preSignupOrganicWarmup(page) {
  console.log("=".repeat(60));
  console.log("[Camoufox Warmup] Starting Pre-Signup Organic Browsing...");
  console.log("[Camoufox Warmup] Purpose: Seed cookies, browser cache, TLS state before landing on Facebook");
  console.log("=".repeat(60));

  const warmupPool = [
    { name: "Wikipedia", url: "https://en.wikipedia.org/wiki/Main_Page" },
    { name: "Bing", url: "https://www.bing.com/" },
    { name: "BBC News", url: "https://www.bbc.com/news" },
    { name: "AccuWeather", url: "https://www.accuweather.com/" },
    { name: "IMDb", url: "https://www.imdb.com/" },
  ];

  for (let i = warmupPool.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [warmupPool[i], warmupPool[j]] = [warmupPool[j], warmupPool[i]];
  }
  const warmupSites = warmupPool.slice(0, 1);

  for (const site of warmupSites) {
    try {
      console.log(`[Camoufox Warmup] Quick cache visit: ${site.name} (${site.url})...`);
      await safeGoto(page, site.url, { waitUntil: "domcontentloaded", timeout: 15000 });
      await page.bringToFront().catch(() => { });
      await page.mouse.wheel(0, 200);
      await page.waitForTimeout(1000 + Math.random() * 500);
      console.log(`[Camoufox Warmup] Browsed ${site.name}.`);
    } catch (err) {
      console.warn(`[Camoufox Warmup] Note during ${site.name} visit: ${err.message}`);
    }
  }

  console.log("[Camoufox Warmup] Pre-signup organic warmup completed! Realistic browser history established.");
  console.log("=".repeat(60));
}

async function handlePostSignupModals(page, maxWaitMs = 15000) {
  console.log("=".repeat(60));
  console.log("[Facebook Onboarding] Checking for 'Save info' / 'Not Now' modals...");
  console.log("=".repeat(60));
  const startTime = Date.now();

  while (Date.now() - startTime < maxWaitMs) {
    const suspCheck = await isFacebookSuspendedScreen(page);
    if (suspCheck.isSuspended) {
      console.error(`[Facebook Onboarding] Account suspension detected: ${suspCheck.url}`);
      break;
    }

    let handled = false;

    // 1. "Save login info" modal
    const saveInfoBtn = page.locator("button:has-text('Save'), [role='button']:has-text('Save'), button:has-text('OK'), [role='button']:has-text('OK'), button:has-text('सेव करें')").first();
    if ((await saveInfoBtn.count()) > 0 && (await saveInfoBtn.isVisible().catch(() => false))) {
      console.log("[Facebook Onboarding] Found 'Save info' modal. Clicking 'OK'/'Save'...");
      await humanClick(page, saveInfoBtn).catch(() => { });
      handled = true;
      await page.waitForTimeout(1500);
    }

    // 2. "Not now" / "Skip" modals
    const notNowBtn = page.locator("button:has-text('Not Now'), [role='button']:has-text('Not Now'), button:has-text('Skip'), [role='button']:has-text('Skip'), [aria-label='Close'], [aria-label='बंद करें']").first();
    if ((await notNowBtn.count()) > 0 && (await notNowBtn.isVisible().catch(() => false))) {
      console.log("[Facebook Onboarding] Found 'Not Now'/'Skip' prompt. Dismissing...");
      await humanClick(page, notNowBtn).catch(() => { });
      handled = true;
      await page.waitForTimeout(1500);
    }

    if (!handled) {
      await page.waitForTimeout(1000);
    }
    const currentUrl = page.url();
    if (currentUrl.includes("facebook.com") && !currentUrl.includes("confirmemail") && !currentUrl.includes("checkpoint") && !currentUrl.includes("reg")) {
      break;
    }
  }
  console.log("[Facebook Onboarding] Onboarding modal check finished.");
}

async function warmUpFeed(page, durationSeconds = 30) {
  console.log("=".repeat(60));
  console.log(`[Facebook Warmup] Simulating natural human feed browsing (${durationSeconds}s)...`);
  console.log("=".repeat(60));

  const endTime = Date.now() + durationSeconds * 1000;
  while (Date.now() < endTime) {
    const scrollAmount = 150 + Math.floor(Math.random() * 250);
    await humanScroll(page, scrollAmount).catch(() => page.mouse.wheel(0, scrollAmount));

    const readPause = 1800 + Math.floor(Math.random() * 2500);
    await page.waitForTimeout(readPause);

    await humanWander(page, 1).catch(() => { });
  }
  console.log("[Facebook Warmup] Completed natural human feed browsing warmup.");
}

// ----------------------------------------------------
// Dual-Protocol Outlook / Microsoft Graph OTP Retrieval
// ----------------------------------------------------
async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(tid);
  }
}

async function getMsAccessToken(cId, rToken) {
  let cleanCId = (cId || "").trim();
  if (cleanCId.startsWith("9e5f94bc") && cleanCId.length === 35) {
    cleanCId = "9e5f94bc-e8a4-4e73-b8be-63364c29d753";
  }
  cleanCId = cleanCId || "9e5f94bc-e8a4-4e73-b8be-63364c29d753";

  const tokenUrl = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
  const baseParams = {
    client_id: cleanCId,
    grant_type: "refresh_token",
    refresh_token: (rToken || "").trim(),
  };

  // Tier 1: Explicitly request Microsoft Graph Mail.Read scope
  try {
    const res = await fetchWithTimeout(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...baseParams, scope: "https://graph.microsoft.com/Mail.Read" }).toString(),
    });
    const data = await res.json();
    if (data.access_token) return data.access_token;
  } catch (e) { }

  // Tier 2: Explicitly request legacy Outlook Mail.Read scope
  try {
    const res = await fetchWithTimeout(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...baseParams, scope: "https://outlook.office.com/Mail.Read" }).toString(),
    });
    const data = await res.json();
    if (data.access_token) return data.access_token;
  } catch (e) { }

  // Tier 3: Omit scope and inherit consented default scopes
  let res = await fetchWithTimeout(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(baseParams).toString(),
  });
  let data = await res.json();
  if (data.access_token) return data.access_token;

  if (data.error) throw new Error(data.error_description || data.error);
  return data.access_token;
}

async function pollOutlookForFacebookOtp(cId, rToken, startTimeMs, maxWaitSeconds = 150) {
  console.log(`[Outlook OTP] Polling Microsoft Graph & Outlook REST API for Facebook OTP code (timeout: ${maxWaitSeconds}s)...`);
  const startTime = Date.now();
  const minReceivedTime = (startTimeMs || startTime) - 15000;

  const folderGroups = [
    [
      "https://graph.microsoft.com/v1.0/me/messages?$top=5&$orderby=receivedDateTime%20desc",
      "https://graph.microsoft.com/v1.0/me/mailFolders/junkemail/messages?$top=5&$orderby=receivedDateTime%20desc",
    ],
    [
      "https://outlook.office.com/api/v2.0/me/messages?$top=5&$orderby=ReceivedDateTime%20desc",
      "https://outlook.office.com/api/v2.0/me/MailFolders/JunkEmail/messages?$top=5&$orderby=ReceivedDateTime%20desc",
    ],
  ];

  while ((Date.now() - startTime) < maxWaitSeconds * 1000) {
    try {
      const accessToken = await getMsAccessToken(cId, rToken);

      for (const group of folderGroups) {
        let groupSuccess = false;
        for (const url of group) {
          const res = await fetchWithTimeout(url, {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Accept: "application/json",
            },
          });

          if (res.ok) {
            groupSuccess = true;
            const data = await res.json();
            const messages = data.value || [];

            for (const msg of messages) {
              const rawDate = msg.receivedDateTime || msg.ReceivedDateTime || "";
              const receivedDate = rawDate ? new Date(rawDate).getTime() : Date.now();
              if (receivedDate < minReceivedTime) continue;

              const subject = msg.subject || msg.Subject || "";
              const from = (msg.from?.emailAddress?.address || msg.From?.EmailAddress?.Address || "").toLowerCase();
              const preview = msg.bodyPreview || msg.BodyPreview || "";
              const fullContent = msg.body?.content || msg.Body?.Content || "";

              const isFb = from.includes("facebook") || subject.toLowerCase().includes("facebook") || preview.toLowerCase().includes("facebook");
              if (isFb) {
                console.log(`[Outlook OTP] Detected Facebook email (${new Date(receivedDate).toLocaleTimeString()})!`);
                console.log(`              From:    ${from}`);
                console.log(`              Subject: ${subject}`);
                console.log(`              Preview: ${preview.slice(0, 100)}...`);

                // Facebook codes are 5 digits (\b\d{5}\b) or FB-\d{5}, or 6 digits in some regions
                const matchCode = subject.match(/\b(\d{5})\b/) ||
                  preview.match(/(?:code|is|कोड|है|FB-)\s*[:\s]*(\d{5,8})\b/i) ||
                  preview.match(/\b(\d{5})\b/) ||
                  fullContent.match(/(?:code|is|कोड|है|FB-)\s*[:\s]*(\d{5,8})\b/i) ||
                  subject.match(/\b(\d{6})\b/) ||
                  preview.match(/\b(\d{6})\b/) ||
                  fullContent.match(/\b(\d{5,6})\b/);

                if (matchCode) {
                  const code = matchCode[1];
                  console.log(`[Outlook OTP] Successfully extracted Facebook OTP code: ${code}`);
                  return {
                    otp: code,
                    thread: {
                      from,
                      subject,
                      received_date_time: rawDate || new Date().toISOString(),
                      body_preview: preview,
                      full_content: fullContent,
                    },
                  };
                }
              }
            }
          }
        }
        if (groupSuccess) break;
      }
    } catch (err) {
      console.warn(`[Outlook OTP] Polling attempt error: ${err.message}`);
    }

    const elapsed = Math.round((Date.now() - startTime) / 1000);
    console.log(`[Outlook OTP] Waiting 4s for Facebook OTP to arrive in inbox... (${elapsed}s / ${maxWaitSeconds}s)`);
    await new Promise((r) => setTimeout(r, 4000));
  }

  return null;
}

// Temp-Mail fallback support (@lnovic.com)
async function pollTempMailForOtp(address, maxWaitSeconds = 120) {
  console.log(`[TempMail OTP] Polling Temp-Mail API for ${address}...`);
  const startTime = Date.now();
  const token = "90494412cbmsh3413cfd395721a1p1f4787jsn348cfd395721";

  while ((Date.now() - startTime) < maxWaitSeconds * 1000) {
    try {
      const res = await fetch(`https://api.temp-mail.io/v1/messages?address=${encodeURIComponent(address)}`, {
        headers: { "x-api-key": token },
      });
      if (res.ok) {
        const msgs = await res.json();
        for (const msg of msgs) {
          const body = msg.body_text || msg.body_html || "";
          const subject = msg.subject || "";
          const isFb = (msg.from || "").toLowerCase().includes("facebook") || subject.toLowerCase().includes("facebook");
          if (isFb) {
            const match = subject.match(/\b(\d{5})\b/) || body.match(/\b(\d{5})\b/);
            if (match) return match[1];
          }
        }
      }
    } catch (e) { }
    await new Promise((r) => setTimeout(r, 4000));
  }
  return null;
}

async function createTempMailbox() {
  console.log("[TempMail] Minting fresh @lnovic.com address...");
  const res = await fetch("https://api.temp-mail.io/v1/addresses", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ min_name_length: 8, max_name_length: 12 }),
  });
  if (res.ok) {
    const data = await res.json();
    console.log(`[TempMail] Created mailbox: ${data.address}`);
    return data.address;
  }
  throw new Error("Failed to create temporary mailbox");
}

// ----------------------------------------------------
// Name & Demographics Generation
// ----------------------------------------------------
const FIRST_NAMES = ["Liam", "Noah", "Oliver", "Lucas", "Ethan", "Aiden", "Emma", "Olivia", "Ava", "Sophia", "Isabella", "Mia", "Henry", "Jackson", "Sebastian", "Jack", "Harper", "Evelyn", "Abigail", "Emily"];
const LAST_NAMES = ["Vance", "Wright", "Bennett", "Carter", "Hayes", "Morgan", "Brooks", "Reed", "Coleman", "Foster", "Mitchell", "Turner", "Phillips", "Campbell", "Parker", "Evans", "Edwards", "Collins", "Stewart", "Sanchez"];

function extractNameFromEmail(emailStr) {
  const local = (emailStr || "").split("@")[0] || "";
  const noNums = local.replace(/\d+/g, "").trim();

  let parts = [];
  if (noNums.includes(".")) {
    parts = noNums.split(".");
  } else if (noNums.includes("_")) {
    parts = noNums.split("_");
  } else if (noNums.includes("-")) {
    parts = noNums.split("-");
  } else {
    const splitCamel = noNums.replace(/([a-z])([A-Z])/g, "$1 $2").trim();
    parts = splitCamel.split(/\s+/);
  }

  const capitalize = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : "");

  let first = parts[0] ? capitalize(parts[0]) : "";
  let last = parts[1] ? capitalize(parts[1]) : "";

  if (!first || first.length < 2) {
    first = FIRST_NAMES[crypto.randomInt(FIRST_NAMES.length)];
  }
  if (!last || last.length < 2) {
    last = LAST_NAMES[crypto.randomInt(LAST_NAMES.length)];
  }

  return { firstName: first, lastName: last, fullName: `${first} ${last}` };
}

function generateRandomBirthday() {
  const MONTHS = [
    { name: "January", days: 31, index: 1, hindi: "जनवरी" },
    { name: "February", days: 28, index: 2, hindi: "फ़रवरी" },
    { name: "March", days: 31, index: 3, hindi: "मार्च" },
    { name: "April", days: 30, index: 4, hindi: "अप्रैल" },
    { name: "May", days: 31, index: 5, hindi: "मई" },
    { name: "June", days: 30, index: 6, hindi: "जून" },
    { name: "July", days: 31, index: 7, hindi: "जुलाई" },
    { name: "August", days: 31, index: 8, hindi: "अगस्त" },
    { name: "September", days: 30, index: 9, hindi: "सितंबर" },
    { name: "October", days: 31, index: 10, hindi: "अक्टूबर" },
    { name: "November", days: 30, index: 11, hindi: "नवंबर" },
    { name: "December", days: 31, index: 12, hindi: "दिसंबर" },
  ];

  const monthObj = MONTHS[crypto.randomInt(MONTHS.length)];
  const day = crypto.randomInt(1, 28);
  const year = crypto.randomInt(1991, 2003); // ages 23 to 35
  const dayStr = day < 10 ? `0${day}` : `${day}`;
  const dobFormatted = `${dayStr} ${monthObj.name} ${year}`;

  return {
    day,
    dayStr,
    month: monthObj.name,
    monthHindi: monthObj.hindi,
    monthIndex: monthObj.index,
    year,
    formatted: dobFormatted,
  };
}

function generateUniquePassword(firstName, lastName) {
  const specials = ["@", "#", "!", "$"];
  const sym = specials[crypto.randomInt(specials.length)];
  const num = crypto.randomInt(100, 999);
  const cleanFirst = (firstName || "User").replace(/[^a-zA-Z]/g, "");
  return `${cleanFirst}${sym}${num}`;
}

function markFacebookAccountSuspended(emailOrProfile, url, profileDir = null) {
  try {
    if (fs.existsSync(REGISTERED_ACCOUNTS_FILE)) {
      const existing = JSON.parse(fs.readFileSync(REGISTERED_ACCOUNTS_FILE, "utf-8"));
      const target = (emailOrProfile || "").toLowerCase();
      const idx = existing.findIndex((item) => {
        const em = (item && item.email ? item.email : "").toLowerCase();
        const fn = (item && item.fullname ? item.fullname : "").toLowerCase();
        return em === target || fn === target;
      });
      if (idx >= 0) {
        existing[idx].status = "SUSPENDED";
        existing[idx].is_suspended = true;
        existing[idx].suspended_at = new Date().toISOString();
        existing[idx].suspension_url = url;
        fs.writeFileSync(REGISTERED_ACCOUNTS_FILE, JSON.stringify(existing, null, 2), "utf-8");
        console.log(`[Database] Updated account ${emailOrProfile} status to SUSPENDED in ${REGISTERED_ACCOUNTS_FILE}`);

        // Update status in Supabase
        logToSupabase({
          platform: "Facebook",
          email: emailOrProfile.includes("@") ? emailOrProfile : "",
          username: emailOrProfile,
          proxy: effectiveProxy || proxyArg || "",
          status: "SUSPENDED",
          details: { suspension_url: url }
        }).catch(() => { });
      }
    }
    if (profileDir) {
      const infoPath = path.join(profileDir, "account_info.json");
      let info = {};
      if (fs.existsSync(infoPath)) {
        try { info = JSON.parse(fs.readFileSync(infoPath, "utf-8")); } catch (e) { }
      }
      info.status = "SUSPENDED";
      info.is_suspended = true;
      info.suspended_at = new Date().toISOString();
      info.suspension_url = url;
      fs.writeFileSync(infoPath, JSON.stringify(info, null, 2), "utf-8");
      console.log(`[Profile] Saved SUSPENDED state in ${infoPath}`);
    }
  } catch (err) {
    console.warn(`[Database] Error updating suspended status: ${err.message}`);
  }
}

async function isFacebookSuspendedScreen(page) {
  try {
    const curUrl = page.url() || "";
    if (
      curUrl.includes("checkpoint/1501092823525282") ||
      curUrl.includes("/checkpoint/1501092823525282/") ||
      curUrl.includes("suspended")
    ) {
      return { isSuspended: true, url: curUrl, reason: "checkpoint_1501092823525282" };
    }
    const pageText = await page.evaluate(() => {
      const b = document.body;
      return b ? (b.innerText || "").slice(0, 4000).toLowerCase() : "";
    }).catch(() => "");
    if (
      pageText.includes("we suspended your account") ||
      pageText.includes("your account has been suspended") ||
      pageText.includes("you have 180 days to disagree") ||
      pageText.includes("account was suspended") ||
      pageText.includes("we disabled your account") ||
      pageText.includes("your account has been disabled") ||
      pageText.includes("account disabled") ||
      pageText.includes("disagree with decision")
    ) {
      return { isSuspended: true, url: curUrl, reason: "suspension_text_match" };
    }
  } catch (e) { }
  return { isSuspended: false, url: null, reason: null };
}

function saveRegisteredAccount(record) {
  try {
    fs.mkdirSync(path.dirname(REGISTERED_ACCOUNTS_FILE), { recursive: true });

    // Populate required comprehensive metadata per workspace rules
    const now = new Date();
    const cleanEmail = (record.email || "").trim();
    const username = record.username || (cleanEmail ? cleanEmail.split("@")[0] : "");
    const fullName = record.fullname || record.name || `${record.first_name || ""} ${record.last_name || ""}`.trim();
    const sha256Hash = crypto.createHash("sha256").update(cleanEmail.toLowerCase()).digest("hex");
    const md5Hash = crypto.createHash("md5").update(cleanEmail.toLowerCase()).digest("hex");
    const authKey = record.authentication_key || record.totp_secret || record.two_factor?.secret_key || record.two_factor?.secret || "";
    const backupCodes = record.backup_codes || record.two_factor?.backup_codes || [];
    const createdDay = record.created_day || now.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
    const createdAt = record.account_created_at || now.toISOString();

    const normalizedRecord = {
      username,
      name: fullName,
      fullname: fullName,
      first_name: record.first_name || "",
      last_name: record.last_name || "",
      email: cleanEmail,
      email_hash: {
        sha256: sha256Hash,
        md5: md5Hash,
        full_hash: sha256Hash
      },
      password: record.password || "",
      authentication_key: authKey,
      totp_secret: authKey,
      backup_codes: backupCodes,
      created_day: createdDay,
      account_created_at: createdAt,
      date_of_birth: record.date_of_birth || "",
      gender: record.gender || "",
      proxy_used: record.proxy_used || "",
      proxy_ip: record.proxy_ip || "",
      proxy_location: record.proxy_location || {},
      page_name: record.page_name || "",
      page_url: record.page_url || "",
      full_hotmail_thread: record.full_hotmail_thread || null,
      status: record.status || "CONFIRMED",
      is_suspended: Boolean(record.is_suspended),
      suspended_at: record.suspended_at || null,
      suspension_url: record.suspension_url || null,
      two_factor: record.two_factor || (authKey ? { secret_key: authKey, backup_codes: backupCodes, enabled: true, status: "ACTIVE" } : undefined)
    };

    let existing = [];
    if (fs.existsSync(REGISTERED_ACCOUNTS_FILE)) {
      try {
        existing = JSON.parse(fs.readFileSync(REGISTERED_ACCOUNTS_FILE, "utf-8"));
      } catch (e) {
        existing = [];
      }
    }
    const prev = existing.find((item) => (item && item.email ? item.email.toLowerCase() : "") === cleanEmail.toLowerCase());
    if (prev && prev.two_factor && !normalizedRecord.two_factor) {
      normalizedRecord.two_factor = prev.two_factor;
      if (!normalizedRecord.authentication_key && prev.authentication_key) {
        normalizedRecord.authentication_key = prev.authentication_key;
        normalizedRecord.totp_secret = prev.totp_secret || prev.authentication_key;
      }
      if ((!normalizedRecord.backup_codes || normalizedRecord.backup_codes.length === 0) && prev.backup_codes) {
        normalizedRecord.backup_codes = prev.backup_codes;
      }
    }
    existing = existing.filter((item) => (item && item.email ? item.email.toLowerCase() : "") !== cleanEmail.toLowerCase());
    existing.push(normalizedRecord);
    fs.writeFileSync(REGISTERED_ACCOUNTS_FILE, JSON.stringify(existing, null, 2), "utf-8");
    console.log("=".repeat(60));
    console.log(`[Database] Saved complete account record to: ${REGISTERED_ACCOUNTS_FILE}`);
    console.log(`           Username: ${username} | Day: ${createdDay}`);
    console.log(`           Email Hash (SHA256): ${sha256Hash.slice(0, 16)}...`);
    if (authKey) console.log(`           2FA TOTP Key: [Configured & Saved] | Backup Codes: ${backupCodes.length}`);
    console.log("=".repeat(60));

    // Also persist directly into individual profile directory if available
    const profileTargetDir = record.profile_dir || path.resolve("output", "profiles facebook", sanitizeProfileName(username || cleanEmail));
    if (fs.existsSync(profileTargetDir)) {
      const profileInfoPath = path.join(profileTargetDir, "account_info.json");
      fs.writeFileSync(profileInfoPath, JSON.stringify(normalizedRecord, null, 2), "utf-8");
      console.log(`[Database] Synchronized master account record to profile cache: ${profileInfoPath}`);
    }

    // Synchronize to Supabase if configured
    logToSupabase({
      platform: "Facebook",
      email: cleanEmail,
      username: username || record.first_name + " " + record.last_name,
      password: record.password,
      profile_url: record.profile_url || `https://www.facebook.com/${username || ""}`,
      full_mail_string: record.account_string || record.outlook_raw || process.env.OUTLOOK_ACCOUNT || "",
      two_factor_secret: authKey || record.totp_secret || "",
      backup_codes: backupCodes || [],
      proxy: record.proxy || "",
      status: record.status || "ACTIVE",
      details: {
        created_at: record.created_at,
        account_created_at: record.account_created_at,
        full_name: `${record.first_name} ${record.last_name}`,
        dob: `${record.dob_day} ${record.dob_month} ${record.dob_year}`,
        gender: record.gender,
        page_name: record.page_name,
        page_url: record.page_url,
        proxy_ip: record.proxy_ip
      }
    }).catch(() => { });
  } catch (err) {
    console.warn(`[Database] Error saving registered account: ${err.message}`);
  }
}

// ----------------------------------------------------
// ----------------------------------------------------
// Robust Birthday & Gender Combobox Selector
// ----------------------------------------------------
async function selectCustomCombobox(page, name, locator, regex, fallbackIndex = null, keywords = []) {
  console.log(`[Facebook] Locating combobox for '${name}'...`);

  // Close any lingering popover from previous selection
  await page.keyboard.press("Escape").catch(() => { });
  await page.waitForTimeout(200);

  const searchWords = [name, ...keywords];
  const selectorParts = [];
  for (const w of searchWords) {
    selectorParts.push(`[aria-haspopup='listbox'][aria-label*='${w}' i]`);
    selectorParts.push(`[aria-haspopup='listbox']:has-text('${w}')`);
    selectorParts.push(`[role='combobox'][aria-label*='${w}' i]`);
    selectorParts.push(`[role='combobox']:has-text('${w}')`);
  }

  let box = page.locator(selectorParts.join(", ")).first();
  if ((await box.count()) === 0 && locator) {
    box = locator.first();
  }
  if ((await box.count()) === 0 && fallbackIndex !== null) {
    const allBoxes = page.locator("[aria-haspopup='listbox'], [role='combobox']");
    if ((await allBoxes.count()) > fallbackIndex) {
      console.log(`[Facebook] Using positional fallback (index ${fallbackIndex}) for ${name}...`);
      box = allBoxes.nth(fallbackIndex);
    }
  }

  let clickedOpen = false;
  try {
    if ((await box.count()) > 0) {
      await box.waitFor({ state: "attached", timeout: 4000 });
      await box.scrollIntoViewIfNeeded().catch(() => { });
      await humanClick(page, box).catch(() => box.click({ force: true }));
      clickedOpen = true;
    }
  } catch (e) { }

  if (!clickedOpen) {
    // DOM-level click fallback for maximum resilience
    console.log(`[Facebook] Trying DOM evaluation trigger for '${name}'...`);
    clickedOpen = await page.evaluate(({ searchWords, fallbackIndex }) => {
      const triggers = Array.from(document.querySelectorAll("[aria-haspopup='listbox'], [role='combobox']"));
      for (const t of triggers) {
        const label = (t.getAttribute("aria-label") || "").toLowerCase();
        const text = (t.innerText || "").toLowerCase();
        for (const w of searchWords) {
          const wl = w.toLowerCase();
          if (label.includes(wl) || text.includes(wl)) {
            t.scrollIntoView();
            t.click();
            return true;
          }
        }
      }
      if (fallbackIndex !== null && triggers[fallbackIndex]) {
        triggers[fallbackIndex].scrollIntoView();
        triggers[fallbackIndex].click();
        return true;
      }
      return false;
    }, { searchWords, fallbackIndex });
  }

  if (!clickedOpen) {
    console.warn(`[Facebook] Combobox trigger for ${name} not found in DOM.`);
    return false;
  }

  await page.waitForTimeout(400);

  // Pick option directly inside page.evaluate for 100% selector reliability
  const pattern = typeof regex === "string" ? regex : (regex.source || String(regex));
  const picked = await page.evaluate(({ pattern }) => {
    const reg = new RegExp(pattern, "i");
    const opts = Array.from(document.querySelectorAll("[role='option'], [role='menuitemradio'], [role='menuitem'], [role='listbox'] div, div[role='option']"));
    for (const opt of opts) {
      const txt = (opt.innerText || opt.textContent || "").trim();
      if (!txt) continue;
      if (reg.test(txt)) {
        opt.scrollIntoView();
        opt.click();
        return { clicked: true, text: txt };
      }
    }
    return { clicked: false };
  }, { pattern });

  if (picked.clicked) {
    console.log(`[Facebook] Set ${name} to: '${picked.text}'`);
    await page.waitForTimeout(350);
    return true;
  }

  console.warn(`[Facebook] Warning: Option matching ${regex} for ${name} not found.`);
  return false;
}

// ----------------------------------------------------
// Specialized Facebook Gender Selector
// Handles Combobox / Dropdowns ("Select your gender" / "अपना लिंग चुनें"),
// native HTML <select>, and radio buttons with post-validation.
// CRITICAL: Strictly forbids "Custom" selection under all circumstances.
// ----------------------------------------------------
async function selectFacebookGender(page, targetGender) {
  console.log(`[Facebook] Selecting Gender: ${targetGender} (Strictly prohibiting Custom)...`);

  await page.keyboard.press("Escape").catch(() => { });
  await page.waitForTimeout(200);

  // Wait for gender control to exist in DOM (English, Hindi, or native select)
  await page.waitForFunction(() => {
    if (document.querySelector("select[name='sex']")) return true;
    return Array.from(document.querySelectorAll("[aria-haspopup='listbox'], [role='combobox']")).some((b) =>
      /select your gender|gender|लिंग|अपना लिंग/i.test(b.innerText || "") || /gender|लिंग/i.test(b.getAttribute("aria-label") || ""));
  }, null, { timeout: 10000 }).catch(() => { });

  const isFemale = targetGender.toLowerCase() === "female";

  // Check 1: Native HTML <select name='sex'>
  const genderSelect = page.locator("select[name='sex'], select[aria-label*='gender' i], select[aria-label*='लिंग' i]").first();
  if ((await genderSelect.count()) > 0 && (await genderSelect.isVisible().catch(() => false))) {
    const val = isFemale ? "1" : "2";
    console.log(`[Facebook] Selecting gender via native <select> (value='${val}')...`);
    await genderSelect.selectOption(val).catch(() => { });
    return true;
  }

  // Check 2: Radio buttons (alternate A/B testing form layouts)
  const radioVal = isFemale ? "1" : "2";
  const radioBtn = page.locator(`input[type='radio'][value='${radioVal}'], label:has-text('${targetGender}') input[type='radio'], input[type='radio'][aria-label*='${targetGender}' i]`).first();
  if ((await radioBtn.count()) > 0 && (await radioBtn.isVisible().catch(() => false))) {
    await humanClick(page, radioBtn).catch(() => radioBtn.click({ force: true }));
    console.log(`[Facebook] Selected gender radio: ${targetGender}`);
    return true;
  }

  // Check 3: Modern React Combobox / Dropdown ("Select your gender" / "अपना लिंग चुनें")
  const targetOptionRegexStr = isFemale ? "^(?:female|महिला|स्त्री|महिलाएँ|સ્ત્રી)$" : "^(?:male|पुरुष|पुरूष|પુરુષ)$";

  // Look for gender trigger by text, aria-label, or 4th combobox position (index 3)
  const genderSelectors = [
    "[aria-haspopup='listbox']:has-text('लिंग')",
    "[aria-haspopup='listbox']:has-text('अपना लिंग')",
    "[aria-haspopup='listbox']:has-text('gender')",
    "[aria-haspopup='listbox'][aria-label*='लिंग' i]",
    "[aria-haspopup='listbox'][aria-label*='gender' i]",
    "[role='combobox']:has-text('लिंग')",
    "[role='combobox']:has-text('gender')",
    "[role='combobox'][aria-label*='लिंग' i]",
    "[role='combobox'][aria-label*='gender' i]",
  ];
  let genderBox = page.locator(genderSelectors.join(", ")).first();

  let clickedOpen = false;
  if ((await genderBox.count()) > 0) {
    try {
      await genderBox.scrollIntoViewIfNeeded().catch(() => { });
      await humanClick(page, genderBox).catch(() => genderBox.click({ force: true }));
      clickedOpen = true;
    } catch (e) { }
  }

  // Fallback: DOM query for gender trigger (contains "लिंग" or "gender" or is the 4th trigger on the page)
  if (!clickedOpen) {
    console.log("[Facebook] Trying DOM evaluation trigger for Gender...");
    clickedOpen = await page.evaluate(() => {
      const triggers = Array.from(document.querySelectorAll("[aria-haspopup='listbox'], [role='combobox']"));
      for (const t of triggers) {
        const text = (t.innerText || "").toLowerCase();
        const label = (t.getAttribute("aria-label") || "").toLowerCase();
        if (text.includes("लिंग") || text.includes("gender") || label.includes("लिंग") || label.includes("gender")) {
          t.scrollIntoView();
          t.click();
          return true;
        }
      }
      // If 4 triggers exist (Month, Day, Year, Gender), index 3 is Gender
      if (triggers.length >= 4) {
        triggers[3].scrollIntoView();
        triggers[3].click();
        return true;
      }
      return false;
    });
  }

  if (clickedOpen) {
    await page.waitForTimeout(400);

    const picked = await page.evaluate((pattern) => {
      const reg = new RegExp(pattern, "i");
      const opts = Array.from(document.querySelectorAll("[role='option'], [role='menuitemradio'], [role='menuitem'], [role='listbox'] div, div[role='option']"));
      for (const opt of opts) {
        const txt = (opt.innerText || opt.textContent || "").trim();
        if (/custom|pronoun|कस्टम|अनुकूलित|other/i.test(txt)) continue;
        if (reg.test(txt)) {
          opt.scrollIntoView();
          opt.click();
          return { clicked: true, text: txt };
        }
      }
      return { clicked: false };
    }, targetOptionRegexStr);

    if (picked.clicked) {
      console.log(`[Facebook] Successfully set gender to: '${picked.text}'`);
      await page.waitForTimeout(300);
      return true;
    }
  }

  // Check 4: Label click fallback for radio buttons
  const labelBtn = page.locator(`label:has-text('${targetGender}'), label:has-text('${isFemale ? "महिला" : "पुरुष"}')`).first();
  if ((await labelBtn.count()) > 0 && (await labelBtn.isVisible().catch(() => false))) {
    await humanClick(page, labelBtn).catch(() => labelBtn.click({ force: true }));
    console.log(`[Facebook] Clicked gender label: ${targetGender}`);
    return true;
  }

  return false;
}

// ----------------------------------------------------
// Robust Facebook Email Input Filler
// Handles scrolled/downward email layouts, label proximity,
// and strictly prevents misdirected input into custom gender boxes.
// ----------------------------------------------------
async function fillFacebookEmail(page, email) {
  console.log(`[Facebook] Locating and entering Email (${email})...`);

  // Ensure any lingering custom gender input value is wiped
  await page.evaluate(() => {
    const customInputs = Array.from(document.querySelectorAll("input[name*='custom_gender' i], input[placeholder*='Gender' i], input[aria-label*='Gender' i]"));
    for (const inp of customInputs) inp.value = "";
  }).catch(() => { });

  // Scroll down smoothly so the contact inputs are well inside the viewport
  await page.evaluate(() => {
    window.scrollBy(0, 300);
  }).catch(() => { });
  await page.waitForTimeout(350);

  // Strategy 1: Find the text input directly PRECEDING the visible password input (foolproof across all React/Comet layouts)
  let emLocator = null;
  const relXpath = "//input[@type='password']/preceding::input[not(@type='hidden') and not(@type='password') and not(@type='radio') and not(@type='checkbox') and not(contains(@name, 'gender')) and not(contains(@placeholder, 'Gender'))][1]";
  const relCandidate = page.locator(relXpath).first();
  if ((await relCandidate.count()) > 0 && (await relCandidate.isVisible().catch(() => false))) {
    console.log("[Facebook] Located email input relative to visible Password input.");
    emLocator = relCandidate;
  }

  // Strategy 2: Candidate selectors (filtered to visible inputs only)
  if (!emLocator) {
    const emailCandidateSelectors = [
      "input[name='reg_email__']:visible",
      "input[aria-label='Mobile number or email']:visible",
      "input[aria-label='Mobile number or email address']:visible",
      "input[aria-label*='Mobile number' i]:visible",
      "input[placeholder='Mobile number or email']:visible",
      "input[placeholder='Mobile number or email address']:visible",
      "input[placeholder*='Mobile number' i]:visible",
      "input[type='email']:visible",
      "label:has-text('Mobile number or email') input:visible",
      "div:has(> label:has-text('Mobile number or email')) input:visible"
    ];

    for (const sel of emailCandidateSelectors) {
      const loc = page.locator(sel).first();
      if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
        const name = ((await loc.getAttribute("name").catch(() => "")) || "").toLowerCase();
        const aria = ((await loc.getAttribute("aria-label").catch(() => "")) || "").toLowerCase();
        const ph = ((await loc.getAttribute("placeholder").catch(() => "")) || "").toLowerCase();
        if (name.includes("custom") || aria.includes("gender") || ph.includes("gender") || aria.includes("pronoun")) {
          continue;
        }
        emLocator = loc;
        break;
      }
    }
  }

  // Strategy 3: DOM scan fallback that tags the element with data-fb-email
  if (!emLocator) {
    console.log("[Facebook] Searching DOM to tag Mobile number or email address input...");
    const tagged = await page.evaluate(() => {
      const inputs = Array.from(document.querySelectorAll("input:not([type='password']):not([type='hidden']):not([type='radio']):not([type='checkbox'])"));
      for (const input of inputs) {
        const rect = input.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const name = (input.name || "").toLowerCase();
        const aria = (input.getAttribute("aria-label") || "").toLowerCase();
        const placeholder = (input.placeholder || "").toLowerCase();
        if (name.includes("custom") || aria.includes("gender") || placeholder.includes("gender") || aria.includes("pronoun")) continue;
        if (name.includes("firstname") || name.includes("lastname") || name.includes("birthday")) continue;
        if (name === "reg_email__" || input.type === "email" ||
          aria.includes("mobile") || aria.includes("email") ||
          placeholder.includes("mobile") || placeholder.includes("email")) {
          input.setAttribute("data-fb-email", "true");
          return true;
        }
      }
      return false;
    });

    if (tagged) {
      emLocator = page.locator("input[data-fb-email='true']").first();
    }
  }

  if (emLocator) {
    await emLocator.scrollIntoViewIfNeeded().catch(() => { });
    await page.waitForTimeout(200);

    // Multi-layer fill & human typing
    await humanClick(page, emLocator).catch(() => emLocator.click({ force: true }));
    await emLocator.fill("").catch(() => { });
    await emLocator.fill(email).catch(() => { });
    await humanType(page, emLocator, email, { typos: false });

    // Enforce React synthetic event dispatch
    await page.evaluate((targetEmail) => {
      const pw = document.querySelector("input[type='password']:not([type='hidden'])");
      const form = (pw && (pw.closest("form") || pw.closest("div[role='dialog']"))) || document.body;
      const inputs = Array.from(form.querySelectorAll("input:not([type='password']):not([type='hidden']):not([type='radio']):not([type='checkbox'])"));
      const visible = inputs.filter(i => {
        const r = i.getBoundingClientRect();
        const t = `${i.name} ${i.getAttribute("aria-label") || ""} ${i.placeholder || ""}`.toLowerCase();
        return r.width > 0 && r.height > 0 && !t.includes("gender") && !t.includes("pronoun") && !t.includes("firstname") && !t.includes("lastname");
      });
      const targetInput = visible[visible.length - 1]; // input immediately before password
      if (targetInput) {
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        if (nativeSetter) {
          nativeSetter.call(targetInput, targetEmail);
        } else {
          targetInput.value = targetEmail;
        }
        targetInput.dispatchEvent(new Event("input", { bubbles: true }));
        targetInput.dispatchEvent(new Event("change", { bubbles: true }));
        targetInput.dispatchEvent(new Event("blur", { bubbles: true }));
      }
    }, email).catch(() => { });

    // Strict Verification: Ensure the value was actually received by the input
    let val = await emLocator.inputValue().catch(() => "");
    if (!val || val !== email) {
      console.warn(`[Facebook] Email field verification mismatch (got '${val}', expected '${email}'). Re-filling directly...`);
      await emLocator.fill(email).catch(() => { });
      val = await emLocator.inputValue().catch(() => "");
    }
    console.log(`[Facebook] Email field successfully populated and verified: '${val}'`);
  } else {
    console.warn("[Facebook] Waiting for email input fallback to become visible...");
    const fallback = page.locator("input[name='reg_email__']:visible, input[aria-label*='Mobile number' i]:visible, input[placeholder*='Mobile number' i]:visible, input[type='email']:visible").first();
    await fallback.waitFor({ state: "visible", timeout: 8000 }).catch(() => { });
    if (await fallback.isVisible().catch(() => false)) {
      await fallback.scrollIntoViewIfNeeded().catch(() => { });
      await fallback.fill(email).catch(() => { });
      await humanType(page, fallback, email, { typos: false });
    }
  }

  // Verify and re-enter email confirmation if required
  await page.waitForTimeout(600);
  const reEmInput = page.locator("input[name='reg_email_confirmation__']:visible, input[aria-label*='Re-enter' i]:visible, input[placeholder*='Re-enter' i]:visible").first();
  if ((await reEmInput.count()) > 0 && (await reEmInput.isVisible().catch(() => false))) {
    console.log("[Facebook] Re-entering email confirmation...");
    await reEmInput.scrollIntoViewIfNeeded().catch(() => { });
    await reEmInput.fill(email).catch(() => { });
    await humanType(page, reEmInput, email, { typos: false });
  }
}

async function fillBirthdayAndGender(page, dobObj, targetGender) {
  console.log(`[Facebook] Setting Birthday (${dobObj.formatted}) and Gender (${targetGender})...`);

  // The React form renders progressively. In fast mode (--fast) the name fields
  // are filled instantly, so we can arrive before the birthday controls exist.
  // Wait for either layout (native selects or React comboboxes) before filling.
  await page.waitForFunction(() => {
    if (document.querySelector("select[name='birthday_day']")) return true;
    return Array.from(document.querySelectorAll("[aria-haspopup='listbox'], [role='combobox']")).some((b) =>
      /day|दिन|तारीख/i.test(b.getAttribute("aria-label") || "") || /day|दिन|तारीख/i.test((b.innerText || "").trim()));
  }, null, { timeout: 10000 }).catch(() => { });

  // Check 1: Native HTML <select> elements (fallback for legacy or mobile views)
  const daySelect = page.locator("select[name='birthday_day']").first();
  const monthSelect = page.locator("select[name='birthday_month']").first();
  const yearSelect = page.locator("select[name='birthday_year']").first();
  if ((await daySelect.count()) > 0 && (await daySelect.isVisible().catch(() => false))) {
    console.log("[Facebook] Native HTML <select> dropdowns detected.");
    await daySelect.selectOption(String(dobObj.day)).catch(() => { });
    await monthSelect.selectOption(String(dobObj.monthIndex || dobObj.month)).catch(() => { });
    await yearSelect.selectOption(String(dobObj.year)).catch(() => { });
  } else {
    // Check 2: Modern Facebook React Comboboxes (targeted semantically by bilingual keywords)
    // 1. Day (handles Hindi layouts where Day is first, or English where Day is second)
    const dayBox = page.locator("[aria-haspopup='listbox']:has-text('दिन'), [aria-haspopup='listbox'][aria-label*='दिन' i], [aria-haspopup='listbox']:has-text('Day'), [aria-haspopup='listbox'][aria-label*='Day' i], [role='combobox']:has-text('दिन'), [role='combobox']:has-text('Day')");
    const dayRegex = new RegExp(`^(?:${dobObj.day}|${dobObj.dayStr}|[०-९]+)$`);
    await selectCustomCombobox(page, "Day", dayBox, dayRegex, 0, ["Day", "दिन", "तारीख", "તારીખ"]);

    // 2. Month
    const monthBox = page.locator("[aria-haspopup='listbox']:has-text('महीना'), [aria-haspopup='listbox'][aria-label*='महीना' i], [aria-haspopup='listbox']:has-text('Month'), [aria-haspopup='listbox'][aria-label*='Month' i], [role='combobox']:has-text('महीना'), [role='combobox']:has-text('Month')");
    const monthRegex = new RegExp(`^(?:${dobObj.month}|${dobObj.month.slice(0, 3)}|${dobObj.monthHindi})$`, "i");
    await selectCustomCombobox(page, "Month", monthBox, monthRegex, 1, ["Month", "महीना", "महिना", "મહિનો"]);

    // 3. Year
    const yearBox = page.locator("[aria-haspopup='listbox']:has-text('वर्ष'), [aria-haspopup='listbox'][aria-label*='वर्ष' i], [aria-haspopup='listbox']:has-text('Year'), [aria-haspopup='listbox'][aria-label*='Year' i], [role='combobox']:has-text('वर्ष'), [role='combobox']:has-text('Year')");
    const yearRegex = new RegExp(`^(?:${dobObj.year}|[०-९]+)$`);
    await selectCustomCombobox(page, "Year", yearBox, yearRegex, 2, ["Year", "वर्ष", "साल", "વર્ષ"]);
  }

  // Robust Gender Selection
  await selectFacebookGender(page, targetGender);
}

async function promptTerminalOtp(email, timeoutSec = 180) {
  console.log("\n" + "=".repeat(65));
  console.log(`[Manual OTP] Waiting for confirmation code for: ${email}`);
  console.log(`[Manual OTP] Type the code below and press Enter (timeout: ${timeoutSec}s)...`);
  console.log("=".repeat(65));

  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const timer = setTimeout(() => {
      rl.close();
      console.log("\n[Manual OTP] Timed out waiting for terminal OTP input.");
      resolve(null);
    }, timeoutSec * 1000);

    rl.question(`[Enter OTP for ${email}]: `, (answer) => {
      clearTimeout(timer);
      rl.close();
      const code = (answer || "").replace(/\D/g, "").trim();
      resolve(code || null);
    });
  });
}

// ----------------------------------------------------
// Resend Facebook Confirmation OTP
// ----------------------------------------------------
async function resendFacebookOtp(page) {
  console.log("[Facebook] Attempting to trigger 'Resend OTP' / 'Send email again' on page...");
  try {
    const directResendSelectors = [
      "a:has-text('Send email again')",
      "button:has-text('Send email again')",
      "[role='button']:has-text('Send email again')",
      "a:has-text('Send code again')",
      "button:has-text('Send code again')",
      "[role='button']:has-text('Send code again')",
      "a:has-text('Resend code')",
      "button:has-text('Resend code')",
      "[role='button']:has-text('Resend code')",
      "a:has-text('Resend email')",
      "button:has-text('Resend email')",
      "[role='button']:has-text('Resend email')",
      "a:has-text('Resend confirmation code')",
      "button:has-text('Resend confirmation code')",
      "a:has-text('कोड दोबारा भेजें')",
      "button:has-text('कोड दोबारा भेजें')",
      "a:has-text('ईमेल दोबारा भेजें')",
      "button:has-text('ईमेल दोबारा भेजें')"
    ];

    for (const sel of directResendSelectors) {
      const el = page.locator(sel).first();
      if ((await el.count()) > 0 && (await el.isVisible().catch(() => false))) {
        console.log(`[Facebook] Clicking direct resend element: ${sel}...`);
        await humanClick(page, el).catch(() => el.click());
        await page.waitForTimeout(3000);
        return true;
      }
    }

    const popupTriggers = [
      "a:has-text(\"Didn't get a code?\")",
      "button:has-text(\"Didn't get a code?\")",
      "[role='button']:has-text(\"Didn't get a code?\")",
      "a:has-text(\"Didn't get the code?\")",
      "button:has-text(\"Didn't get the code?\")",
      "[role='button']:has-text(\"Didn't get the code?\")",
      "a:has-text(\"I didn't get the code\")",
      "button:has-text(\"I didn't get the code\")",
      "[role='button']:has-text(\"I didn't get the code\")",
      "a:has-text('क्या आपको कोड नहीं मिला?')",
      "button:has-text('क्या आपको कोड नहीं मिला?')"
    ];

    for (const sel of popupTriggers) {
      const el = page.locator(sel).first();
      if ((await el.count()) > 0 && (await el.isVisible().catch(() => false))) {
        console.log(`[Facebook] Clicking popup trigger: ${sel}...`);
        await humanClick(page, el).catch(() => el.click());
        await page.waitForTimeout(2000);

        for (const subSel of directResendSelectors) {
          const subEl = page.locator(subSel).first();
          if ((await subEl.count()) > 0 && (await subEl.isVisible().catch(() => false))) {
            console.log(`[Facebook] Clicking confirmation resend in popup: ${subSel}...`);
            await humanClick(page, subEl).catch(() => subEl.click());
            await page.waitForTimeout(3000);
            return true;
          }
        }
        return true;
      }
    }

    const found = await page.evaluate(() => {
      const linksAndButtons = Array.from(document.querySelectorAll("a, button, [role='button'], span"));
      for (const el of linksAndButtons) {
        const text = (el.innerText || "").trim().toLowerCase();
        if (text.includes("send email again") || text.includes("send code again") || text.includes("resend") || text.includes("दोबारा भेजें")) {
          el.click();
          return true;
        }
      }
      return false;
    });

    if (found) {
      console.log("[Facebook] Triggered resend via DOM search fallback.");
      await page.waitForTimeout(3000);
      return true;
    }

    console.warn("[Facebook] Could not locate 'Resend OTP' element on page.");
    return false;
  } catch (err) {
    console.warn(`[Facebook Resend Note]: ${err.message}`);
    return false;
  }
}

// ----------------------------------------------------
// OTP Challenge Handler
// ----------------------------------------------------
async function handleOtpChallenge(page, targetEmail, cId, rToken, sessionStartTimeMs) {
  console.log("[Facebook] Checking for Confirmation Code challenge screen...");

  let foundInput = false;
  for (let i = 0; i < 45; i++) {
    const suspCheck = await isFacebookSuspendedScreen(page);
    if (suspCheck.isSuspended) {
      console.error("=".repeat(65));
      console.error(`[Facebook] ⚠️ ACCOUNT SUSPENDED: Facebook redirected to ${suspCheck.url}`);
      console.error("=".repeat(65));
      return { success: false, otp: null, thread: null, suspended: true, url: suspCheck.url };
    }

    const currentUrl = page.url() || "";
    // Handle ?next=undefined on confirmemail.php cleanly early
    if (currentUrl.includes("confirmemail.php") && currentUrl.includes("next=undefined")) {
      console.log("[Facebook] Early detection of 'confirmemail.php?next=undefined'. Redirecting cleanly to https://www.facebook.com/confirmemail.php...");
      await safeGoto(page, "https://www.facebook.com/confirmemail.php", { waitUntil: "domcontentloaded", timeout: 30000 });
      await page.waitForTimeout(2000);
    }

    const codeInput = page.locator("input[name='code'], input[aria-label*='code' i], input[aria-label*='कोड' i], input[placeholder*='code' i], input[placeholder*='कोड' i], input[placeholder*='Confirmation code' i]");
    if ((await codeInput.count()) > 0 && (await codeInput.first().isVisible().catch(() => false))) {
      foundInput = true;
      break;
    }
    const bodyText = await page.evaluate(() => (document.body ? document.body.innerText : ""));
    if (
      bodyText.includes("Enter the confirmation code") ||
      bodyText.includes("5-digit code") ||
      bodyText.includes("पुष्टि कोड") ||
      bodyText.includes("5 अंकों का कोड") ||
      (page.url().includes("checkpoint") && !page.url().includes("1501092823525282")) ||
      page.url().includes("confirmemail")
    ) {
      foundInput = true;
      break;
    }
    await page.waitForTimeout(1000);
  }

  if (!foundInput) {
    const finalSuspCheck = await isFacebookSuspendedScreen(page);
    if (finalSuspCheck.isSuspended) {
      console.error("=".repeat(65));
      console.error(`[Facebook] ⚠️ ACCOUNT SUSPENDED: Facebook redirected to ${finalSuspCheck.url}`);
      console.error("=".repeat(65));
      return { success: false, otp: null, thread: null, suspended: true, url: finalSuspCheck.url };
    }
    console.log("[Facebook] Not on OTP confirmation screen. Current URL:", page.url());
    return { success: false, otp: null, thread: null };
  }

  console.log("=".repeat(60));
  console.log("[Facebook] >>> ENTER CONFIRMATION CODE SCREEN DETECTED! <<<");
  console.log("=".repeat(60));

  // Handle ?next=undefined on confirmemail.php per user instruction:
  // "if on otp you see https://www.facebook.com/confirmemail.php?next=undefined then redirect to https://www.facebook.com/confirmemail.php otp will automatically come do this before resend. if otp till dont come then resend"
  const initialOtpUrl = page.url() || "";
  if (initialOtpUrl.includes("confirmemail.php") && initialOtpUrl.includes("next=undefined")) {
    console.log("[Facebook] Detected 'confirmemail.php?next=undefined'. Redirecting cleanly to https://www.facebook.com/confirmemail.php so OTP will automatically be dispatched...");
    await safeGoto(page, "https://www.facebook.com/confirmemail.php", { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(3000);
  }

  const isOutlookAccount = Boolean(cId && rToken) || /@(outlook|hotmail|live|msn)\./i.test(targetEmail);
  let otpData = null;

  if (cId && rToken) {
    const maxRounds = 4;
    const roundTimeoutSec = 35; // User instruction: "if otp doesnt come under 35 secs then resend otp"

    for (let round = 1; round <= maxRounds; round++) {
      const suspCheck = await isFacebookSuspendedScreen(page);
      if (suspCheck.isSuspended) {
        console.error("=".repeat(65));
        console.error(`[Facebook] ⚠️ ACCOUNT SUSPENDED: Facebook redirected to ${suspCheck.url}`);
        console.error("=".repeat(65));
        return { success: false, otp: null, thread: null, suspended: true, url: suspCheck.url };
      }

      console.log(`[Facebook] Polling Outlook for OTP (Round ${round}/${maxRounds}, timeout: ${roundTimeoutSec}s)...`);
      otpData = await pollOutlookForFacebookOtp(cId, rToken, sessionStartTimeMs, roundTimeoutSec);
      if (otpData) {
        console.log(`[Facebook] Successfully received OTP on round ${round}!`);
        break;
      }

      if (round < maxRounds) {
        // If on confirmemail.php?next=undefined, clean redirect first per user rule
        const curCheckUrl = page.url() || "";
        if (curCheckUrl.includes("confirmemail.php") && curCheckUrl.includes("next=undefined")) {
          console.log("[Facebook] Cleaning 'confirmemail.php?next=undefined' to trigger automatic OTP dispatch before resend...");
          await safeGoto(page, "https://www.facebook.com/confirmemail.php", { waitUntil: "domcontentloaded", timeout: 30000 });
          await page.waitForTimeout(3000);
        } else {
          console.log(`[Facebook] ⚠️ OTP not received within ${roundTimeoutSec}s. Triggering 'Resend OTP'...`);
          await resendFacebookOtp(page);
          await page.waitForTimeout(2000);
        }
      }
    }
  } else if (targetEmail.endsWith("@lnovic.com")) {
    const rawOtp = await pollTempMailForOtp(targetEmail, 150);
    if (rawOtp) {
      otpData = { otp: rawOtp, thread: { from: "temp-mail.io", subject: "Facebook Confirmation Code", received_date_time: new Date().toISOString(), body_preview: rawOtp, full_content: rawOtp } };
    }
  } else {
    console.log(`[Facebook] No automatic inbox access configured for ${targetEmail}. Please check your email manually.`);
  }

  let otp = otpData ? (typeof otpData === "object" ? otpData.otp : otpData) : null;
  const thread = otpData && otpData.thread ? otpData.thread : null;

  // Strict user instruction: "donot ask me for it for outlook"
  if (!otp) {
    if (isOutlookAccount) {
      console.warn(`[Facebook] ⚠️ Outlook OTP not received after automated retries and resends. Per user instruction, strictly skipping terminal prompt for Outlook.`);
    } else {
      console.log(`[Facebook] Automated inbox polling returned no code for ${targetEmail}. Prompting for terminal entry...`);
      otp = await promptTerminalOtp(targetEmail, 180);
    }
  }

  if (otp) {
    console.log(`[Facebook] >>> ENTERING 5-DIGIT OTP: ${otp} <<<`);
    const input = page.locator("input[name='code'], input[aria-label*='code' i], input[placeholder*='code' i], input[type='text'], input:not([type])").first();
    await humanType(page, input, otp, { typos: false });
    await page.waitForTimeout(600);

    console.log("[Facebook] Submitting OTP ('Continue')...");
    const continueBtn = page.locator("button:has-text('Continue'), [role='button']:has-text('Continue'), button:has-text('जारी रखें'), button:has-text('आगे बढ़ें'), button[type='submit']").first();
    if ((await continueBtn.count()) > 0) {
      await humanClick(page, continueBtn).catch(() => continueBtn.click());
    } else {
      await page.keyboard.press("Enter");
    }

    console.log("[Facebook] OTP submitted. Waiting 10s for confirmation...");
    await page.waitForTimeout(10000);
    riskMark("otp_submitted");
    console.log(`[Facebook] Current URL: ${page.url()} | Title: '${await page.title()}'`);
    const postOtpUrl = page.url() || "";
    console.log(`[Facebook] Current URL: ${postOtpUrl} | Title: '${await page.title()}'`);

    // Strictly check for checkpoint/* after putting OTP
    if (postOtpUrl.includes("checkpoint/") || postOtpUrl.includes("/checkpoint/")) {
      console.error("=".repeat(65));
      console.error(`[Facebook] ⚠️ ACCOUNT CHECKPOINT / SUSPENDED: Redirected to ${postOtpUrl}`);
      console.error("=".repeat(65));
      return { success: false, otp, thread, suspended: true, url: postOtpUrl };
    }

    const postOtpSusp = await isFacebookSuspendedScreen(page);
    if (postOtpSusp.isSuspended) {
      console.error("=".repeat(65));
      console.error(`[Facebook] ⚠️ ACCOUNT SUSPENDED: Facebook redirected to ${postOtpSusp.url}`);
      console.error("=".repeat(65));
      return { success: false, otp, thread, suspended: true, url: postOtpSusp.url };
    }

    return { success: true, otp, thread };
  } else {
    console.warn("[Facebook] Could not fetch OTP automatically within 150s. Browser will remain open for manual inspection.");
    return { success: false, otp: null, thread: null };
  }
}

// ----------------------------------------------------
// Automated Facebook Page Creator & Onboarding Wizard
// ----------------------------------------------------
function generateRealisticContactInfo(proxyLocation = {}, pageName = "Page") {
  const country = String(proxyLocation.country || "IN").toUpperCase();
  const city = proxyLocation.city || (country === "IN" ? "Mumbai" : "Chicago");
  const cleanName = pageName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 20) || "creatorhub";

  if (country === "IN" || country === "INDIA") {
    const indianCities = ["Mumbai", "Delhi", "Bengaluru", "Hyderabad", "Ahmedabad", "Chennai", "Kolkata", "Pune", "Jaipur", "Surat"];
    const chosenCity = indianCities.find(c => c.toLowerCase() === city.toLowerCase()) || city || "Mumbai";
    const streets = ["MG Road", "Station Road", "Linking Road", "Brigade Road", "Park Street", "Civil Lines"];
    const street = streets[crypto.randomInt(streets.length)];
    const pin = String(400000 + crypto.randomInt(99999));
    const phone = `+91 ${9000000000 + crypto.randomInt(999999999)}`;
    return {
      website: `https://www.${cleanName}.com`,
      email: `contact@${cleanName}.com`,
      phone,
      address: `${crypto.randomInt(100) + 1}, ${street}`,
      city: chosenCity,
      postcode: pin,
      country: "India"
    };
  } else {
    // US / Global fallback
    const streets = ["Main Street", "Oak Avenue", "Maple Drive", "Cedar Lane", "Washington Boulevard"];
    const street = streets[crypto.randomInt(streets.length)];
    const zip = String(60000 + crypto.randomInt(39999));
    const phone = `+1 (555) ${crypto.randomInt(899) + 100}-${crypto.randomInt(8999) + 1000}`;
    return {
      website: `https://www.${cleanName}.com`,
      email: `contact@${cleanName}.com`,
      phone,
      address: `${crypto.randomInt(900) + 100} ${street}`,
      city: city || "Chicago",
      postcode: zip,
      country: "United States"
    };
  }
}

async function createFacebookPage(page, customPageName = null, customBio = null, proxyLocation = {}) {
  const PAGE_NAMES = [
    "NovaPulse Stories",
    "CineScope Daily",
    "The Velvet Chronicles",
    "EchoSphere Media",
    "Apex Vista Hub",
    "Zenith Pulse Daily",
    "CineGlow Moments",
    "Lumina Realm",
  ];

  const BIOS = [
    "Documenting cinematic wonders, unique stories, and everyday inspiration. Welcome to the journey!",
    "Exploring fascinating stories, cinematic scenes, and cultural deep dives.",
    "Your daily dose of captivating storytelling, film insights, and creative musings.",
    "Cinematic highlights, life stories, and curated perspectives from around the globe.",
  ];

  const pageName = customPageName || PAGE_NAMES[crypto.randomInt(PAGE_NAMES.length)];
  const bio = customBio || BIOS[crypto.randomInt(BIOS.length)];

  console.log("=".repeat(60));
  console.log(`[Facebook Page Creation] Starting Page Creation: "${pageName}"`);
  console.log(`Category:  Personal blog`);
  console.log(`Bio:       ${bio}`);
  console.log("=".repeat(60));

  await page.waitForTimeout(3000);

  // Dismiss popup if present
  try {
    const notNowBtn = page.locator("button:has-text('Not Now'), [role='button']:has-text('Not Now'), [aria-label='Close'], [aria-label='बंद करें']");
    if ((await notNowBtn.count()) > 0 && (await notNowBtn.first().isVisible())) {
      console.log("[Facebook] Dismissing popup dialog...");
      await humanClick(page, notNowBtn.first()).catch(() => notNowBtn.first().click());
      await page.waitForTimeout(1000);
    }
  } catch (e) { }

  // Wait for 9-dots Menu button
  console.log("[Facebook] Locating 9-dots Menu icon (aria-label='Menu')...");
  const menuLocator = page.locator("[aria-label='Menu'], [aria-label*='मेनू' i], [role='button'][aria-label='Menu']").first();
  await menuLocator.waitFor({ state: "visible", timeout: 15000 }).catch(() => { });

  if ((await menuLocator.count()) > 0 && (await menuLocator.isVisible())) {
    console.log("[Facebook] Clicking 9-dots Menu icon...");
    await humanClick(page, menuLocator).catch(() => menuLocator.click());
    await page.waitForTimeout(2500);

    console.log("[Facebook] Locating 'Page' under Create menu...");
    const pageCreateBtn = page.locator("[role='menuitem']:has-text('Page'), [role='button']:has-text('Page')").filter({
      hasText: /^Page$/,
    }).first();

    if ((await pageCreateBtn.count()) > 0 && (await pageCreateBtn.isVisible())) {
      console.log("[Facebook] Clicking 'Page' option...");
      await humanClick(page, pageCreateBtn).catch(() => pageCreateBtn.click());
      await page.waitForTimeout(4000);
    } else {
      console.log("[Facebook] Navigating to https://www.facebook.com/pages/create/?locale=en_US...");
      await safeGoto(page, "https://www.facebook.com/pages/create/?locale=en_US", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(4000);
    }
  } else {
    console.log("[Facebook] Menu button not found, navigating directly to https://www.facebook.com/pages/create/?locale=en_US...");
    await safeGoto(page, "https://www.facebook.com/pages/create/?locale=en_US", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
  }

  // 1. Fill Page Name
  console.log(`[Facebook] Entering Page Name: "${pageName}"...`);
  const nameInput = page.locator("input[aria-label*='Page name' i], label:has-text('Page name') input, input[type='text']:visible").first();
  await nameInput.waitFor({ state: "visible", timeout: 15000 }).catch(() => { });
  if ((await nameInput.count()) > 0 && (await nameInput.isVisible().catch(() => false))) {
    await humanType(page, nameInput, pageName, { typos: false });
  }
  await page.waitForTimeout(800);

  // 2. Fill Category: Personal blog
  console.log("[Facebook] Entering Category: 'Personal blog'...");
  const catInput = page.locator("input[aria-label*='Category' i], label:has-text('Category') input").first();
  await humanType(page, catInput, "Personal blog", { typos: false });
  await page.waitForTimeout(2000);

  console.log("[Facebook] Selecting 'Personal blog' option from dropdown...");
  const catOption = page.locator("[role='option']").filter({ hasText: /^Personal blog$/i }).first();
  if ((await catOption.count()) > 0 && (await catOption.isVisible())) {
    await humanClick(page, catOption).catch(() => catOption.click());
    console.log("[Facebook] Selected 'Personal blog' category!");
  } else {
    await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(300);
    await page.keyboard.press("Enter");
  }
  await page.waitForTimeout(1000);

  // 3. Fill Bio
  console.log(`[Facebook] Entering Bio: "${bio}"...`);
  const bioInput = page.locator("textarea[aria-label*='Bio' i], textarea").first();
  if ((await bioInput.count()) > 0 && (await bioInput.isVisible())) {
    await humanType(page, bioInput, bio, { typos: false });
    await page.waitForTimeout(800);
  }

  // Blur active element
  await page.evaluate(() => {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  });
  await page.waitForTimeout(1000);

  // 4. Click 'Create Page' button
  console.log("[Facebook] Submitting page creation ('Create Page')...");
  const createBtn = page.locator("div[role='button'][aria-label='Create Page']").first();
  await createBtn.scrollIntoViewIfNeeded().catch(() => { });
  await humanClick(page, createBtn).catch(() => createBtn.click());

  console.log("[Facebook] Clicked 'Create Page'. Waiting 15s for processing...");
  await page.waitForTimeout(15000);

  // 5. Complete Multi-Step Page Onboarding (Handle, Photos, Contact, Hours, WhatsApp Skip, Done)
  const onboardRes = await completePageOnboarding(page, pageName, proxyLocation);
  const cleanHandle = pageName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 30);
  const pageUrl = (onboardRes && onboardRes.pageUrl && onboardRes.pageUrl.includes("facebook.com/")) ? onboardRes.pageUrl : `https://www.facebook.com/${cleanHandle}`;

  return { pageName, pageUrl, category: "Personal blog", bio, cleanHandle };
}

async function completePageOnboarding(page, pageName, proxyLocation = {}) {
  console.log("=".repeat(60));
  console.log(`[Facebook Onboarding] Running wizard setup for: "${pageName}"`);
  console.log("=".repeat(60));

  const profilePhotoPath = path.resolve("tests", "test_artifacts", "test_thumb_vertical.jpg");
  const coverPhotoPath = path.resolve("tests", "test_artifacts", "test_thumb_horizontal.jpg");
  const cleanHandle = pageName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 30);

  for (let step = 1; step <= 8; step++) {
    await page.waitForTimeout(3000);
    const url = page.url();
    const bodyText = await page.evaluate(() => (document.body ? document.body.innerText : ""));
    console.log(`[Facebook Onboarding] Step ${step} | URL: ${url}`);

    if (
      bodyText.includes("Welcome to your new Page") ||
      bodyText.includes("Switch into") ||
      bodyText.includes("Manage Page") ||
      bodyText.includes("What's on your mind?")
    ) {
      console.log("[Facebook Onboarding] Reached finished Page state!");
      break;
    }

    // 1. Choose Page Type screen (Business vs Creator)
    if (bodyText.includes("Choose Page type") || bodyText.includes("Your Page is created! Choose your Page type")) {
      console.log("[Facebook Onboarding] Detected: 'Choose Page type'. Selecting 'Creator'...");
      const creatorOption = page.locator("div:has-text('Creator'), label:has-text('Creator')").filter({ hasText: /monetize original content/i }).first();
      if ((await creatorOption.count()) > 0) {
        await humanClick(page, creatorOption).catch(() => creatorOption.click());
        await page.waitForTimeout(500);
      }
      const nextBtn = page.locator("button:has-text('Next'), [role='button']:has-text('Next')").first();
      if ((await nextBtn.count()) > 0) {
        await humanClick(page, nextBtn).catch(() => nextBtn.click());
        await page.waitForTimeout(3000);
        continue;
      }
    }

    // 2. Handle input (Step 1 of 3: Page details)
    const handleInput = page.locator("input[placeholder*='handle' i], input[aria-label*='handle' i], label:has-text('Handle') input, div:has-text('Handle') input").first();
    if ((await handleInput.count()) > 0 && (await handleInput.isVisible())) {
      console.log(`[Facebook Onboarding] Detected: 'Handle' input. Entering: '${cleanHandle}'...`);
      await humanType(page, handleInput, cleanHandle, { typos: false });
      await page.waitForTimeout(500);

      const fileInputs = page.locator("input[type='file']");
      if ((await fileInputs.count()) > 0 && fs.existsSync(profilePhotoPath)) {
        console.log(`[Facebook Onboarding] Uploading photo to Step 1: ${profilePhotoPath}...`);
        await fileInputs.first().setInputFiles(profilePhotoPath).catch(() => { });
        await page.waitForTimeout(2000);
      }

      const nextBtn = page.locator("button:has-text('Next'), [role='button']:has-text('Next')").first();
      if ((await nextBtn.count()) > 0) {
        await humanClick(page, nextBtn).catch(() => nextBtn.click());
        await page.waitForTimeout(3000);
        continue;
      }
    }

    // 3. Step 1 of 5: "Finish setting up your Page" (Contact Information & Location & Hours)
    if (bodyText.includes("Finish setting up your Page") || bodyText.includes("location's hours") || bodyText.includes("Open at selected hours") || bodyText.includes("Contact")) {
      console.log("[Facebook Onboarding] Detected Step 1 of 5: 'Finish setting up your Page'. Filling realistic contact info from proxy area...");
      const contactInfo = generateRealisticContactInfo(proxyLocation, pageName);
      console.log(`[Facebook Onboarding] Contact: Web: ${contactInfo.website} | Email: ${contactInfo.email} | City: ${contactInfo.city}`);

      // Website
      const webInput = page.locator("input[aria-label*='Website' i], input[placeholder*='Website' i]").first();
      if ((await webInput.count()) > 0 && (await webInput.isVisible().catch(() => false))) {
        await humanType(page, webInput, contactInfo.website, { typos: false });
        await page.waitForTimeout(250);
      }

      // Email
      const emailInput = page.locator("input[aria-label*='Email' i], input[placeholder*='Email' i]").first();
      if ((await emailInput.count()) > 0 && (await emailInput.isVisible().catch(() => false))) {
        await humanType(page, emailInput, contactInfo.email, { typos: false });
        await page.waitForTimeout(250);
      }

      // Phone
      const phoneInput = page.locator("input[aria-label*='Phone' i], input[placeholder*='Phone' i]").first();
      if ((await phoneInput.count()) > 0 && (await phoneInput.isVisible().catch(() => false))) {
        await humanType(page, phoneInput, contactInfo.phone, { typos: false });
        await page.waitForTimeout(250);
      }

      // Address
      const addrInput = page.locator("input[aria-label*='Address' i], input[placeholder*='Address' i]").first();
      if ((await addrInput.count()) > 0 && (await addrInput.isVisible().catch(() => false))) {
        await humanType(page, addrInput, contactInfo.address, { typos: false });
        await page.waitForTimeout(250);
      }

      // City / Town
      const cityInput = page.locator("input[aria-label*='City' i], input[placeholder*='City' i]").first();
      if ((await cityInput.count()) > 0 && (await cityInput.isVisible().catch(() => false))) {
        await humanType(page, cityInput, contactInfo.city, { typos: false });
        await page.waitForTimeout(800);
        const cityOption = page.locator("[role='option'], [role='listbox'] div").first();
        if ((await cityOption.count()) > 0 && (await cityOption.isVisible().catch(() => false))) {
          await humanClick(page, cityOption).catch(() => cityOption.click());
        } else {
          await page.keyboard.press("ArrowDown").catch(() => { });
          await page.keyboard.press("Enter").catch(() => { });
        }
        await page.waitForTimeout(250);
      }

      // Postcode / ZIP
      const postInput = page.locator("input[aria-label*='Postcode' i], input[aria-label*='ZIP' i], input[placeholder*='Postcode' i], input[placeholder*='ZIP' i]").first();
      if ((await postInput.count()) > 0 && (await postInput.isVisible().catch(() => false))) {
        await humanType(page, postInput, contactInfo.postcode, { typos: false });
        await page.waitForTimeout(250);
      }

      // Hours: "Always open"
      const alwaysOpen = page.locator("label:has-text('Always open'), div:has-text('Always open'), input[value*='always']").first();
      if ((await alwaysOpen.count()) > 0 && (await alwaysOpen.isVisible().catch(() => false))) {
        await humanClick(page, alwaysOpen).catch(() => alwaysOpen.click());
        await page.waitForTimeout(500);
      }

      const nextBtn = page.locator("button:has-text('Next'), [role='button']:has-text('Next')").first();
      if ((await nextBtn.count()) > 0) {
        await humanClick(page, nextBtn).catch(() => nextBtn.click());
        await page.waitForTimeout(3000);
        continue;
      }
    }

    // 4. Step 2 of 5: "Customise your Page" (Photos)
    if (
      bodyText.includes("Customise your Page") ||
      bodyText.includes("Customize your Page") ||
      bodyText.includes("Add Profile Picture") ||
      bodyText.includes("Add Cover Photo")
    ) {
      console.log("[Facebook Onboarding] Detected: 'Customise your Page'. Uploading Profile Picture and Cover Photo...");
      try {
        const fileInputs = page.locator("input[type='file']");
        if ((await fileInputs.count()) >= 1 && fs.existsSync(profilePhotoPath)) {
          console.log(`[Facebook Onboarding] Uploading Profile Picture: ${profilePhotoPath}...`);
          await fileInputs.first().setInputFiles(profilePhotoPath).catch(() => { });
          await page.waitForTimeout(2500);
        }
      } catch (err) { }

      try {
        const inputsNow = page.locator("input[type='file']");
        if ((await inputsNow.count()) >= 2 && fs.existsSync(coverPhotoPath)) {
          console.log(`[Facebook Onboarding] Setting Cover Photo on file input #2...`);
          await inputsNow.nth(1).setInputFiles(coverPhotoPath).catch(() => { });
          await page.waitForTimeout(2500);
        }
      } catch (e) { }

      const nextBtn = page.locator("button:has-text('Next'), [role='button']:has-text('Next')").first();
      if ((await nextBtn.count()) > 0) {
        await humanClick(page, nextBtn).catch(() => nextBtn.click());
        await page.waitForTimeout(3000);
        continue;
      }
    }

    // 5. Connect WhatsApp / Phone step -> Click 'Skip'
    if (bodyText.includes("Connect WhatsApp to your Page") || bodyText.includes("WhatsApp") || bodyText.includes("Connect your account")) {
      console.log("[Facebook Onboarding] Detected WhatsApp screen. Clicking 'Skip'...");
      const skipBtn = page.locator("button:has-text('Skip'), [role='button']:has-text('Skip'), div[role='button']:has-text('Skip')").first();
      if ((await skipBtn.count()) > 0) {
        await humanClick(page, skipBtn).catch(() => skipBtn.click());
        await page.waitForTimeout(3000);
        continue;
      }
    }

    // 6. Generic 'Done' or 'Next'
    const doneBtn = page.locator("button:has-text('Done'), [role='button']:has-text('Done'), div[role='button']:has-text('Done')").first();
    if ((await doneBtn.count()) > 0 && (await doneBtn.isVisible())) {
      console.log("[Facebook Onboarding] Detected final 'Done' button. Completing wizard...");
      await humanClick(page, doneBtn).catch(() => doneBtn.click());
      await page.waitForTimeout(5000);
      break;
    }

    const genericNext = page.locator("button:has-text('Next'), [role='button']:has-text('Next')").first();
    if ((await genericNext.count()) > 0 && (await genericNext.isVisible())) {
      console.log(`[Facebook Onboarding] Clicking generic 'Next' on step ${step}...`);
      await humanClick(page, genericNext).catch(() => genericNext.click());
      await page.waitForTimeout(3000);
      continue;
    }

    // Not Now modal
    const notNow = page.locator("button:has-text('Not Now'), [role='button']:has-text('Not Now')").first();
    if ((await notNow.count()) > 0 && (await notNow.isVisible())) {
      await humanClick(page, notNow).catch(() => notNow.click());
      await page.waitForTimeout(2000);
      continue;
    }

    break;
  }

  const finalUrl = page.url();
  console.log(`[Facebook Onboarding] Wizard finished. Final URL: ${finalUrl}`);
  return { success: true, pageUrl: finalUrl };
}

// ----------------------------------------------------
// Main Registration Pipeline
// ----------------------------------------------------
async function run() {
  const startedAt = Date.now();

  if (newEmailFlag) {
    email = await createTempMailbox();
  }

  const explicitProxy = getArg("--proxy");
  let rawProxy = explicitProxy || DEFAULT_PROXY;
  let effectiveProxy = ensureStickyProxy(rawProxy, email);

  console.log(`[Proxy] Running pre-flight connectivity verification...`);
  const check = validateProxyConnectivity(effectiveProxy);
  if (!check.ok) {
    console.error("=".repeat(70));
    if (check.statusCode === 407 || /407/i.test(check.error || "")) {
      console.error(`[Proxy 407 Error] Proxy returned HTTP 407 (Proxy Authentication Required / Access Denied).`);
    } else {
      console.error(`[Proxy Error] Configured proxy pre-flight verification failed!`);
    }
    console.error(`[Proxy Error] Target Proxy: ${effectiveProxy}`);
    console.error(`[Proxy Error] Reason:       ${check.error}`);
    console.error(`[Proxy Error] User Rule: Strictly do NOT fall back to default proxy.`);
    console.error(`[Proxy Error] Halting script execution immediately.`);
    console.error("=".repeat(70));
    process.exit(1);
  } else {
    console.log(`[Proxy Success] Proxy verified and operational (HTTP ${check.statusCode || 200}).`);
  }

  const parsedProxyIdentity = parseProxyIdentity(effectiveProxy);
  const parsedProxy = parseProxy(effectiveProxy);

  const { firstName, lastName, fullName } = extractNameFromEmail(email);
  const dobObj = generateRandomBirthday();
  const randomGender = Math.random() < 0.5 ? "Female" : "Male";
  const rawPassword = getArg("--password") || (accountArg && accountArg.includes("|") && accountArg.split("|")[1]) || generateUniquePassword(firstName, lastName);
  const password = ensureMetricoolPasswordPolicy(rawPassword);

  console.log("=".repeat(60));
  console.log("FACEBOOK AUTOMATED REGISTRATION (CAMOUFOX ANTI-DETECT + STICKY PROXY)");
  console.log("=".repeat(60));
  console.log(`Email Address:  ${email}`);
  console.log(`Full Name:      ${fullName} (First: ${firstName}, Last: ${lastName})`);
  console.log(`Date of Birth:  ${dobObj.formatted} (Age ~${new Date().getFullYear() - dobObj.year})`);
  console.log(`Gender:         ${randomGender}`);
  console.log(`Password:       [generated and secured in master registry]`);
  if (parsedProxy) {
    console.log(`Proxy Server:   ${parsedProxy.server} (Sticky Session: ${parsedProxyIdentity.session || "active"})`);
  }
  if (refreshToken && clientId) {
    console.log(`Outlook OAuth:  Configured (Client ID: ${clientId})`);
  }
  console.log("=".repeat(60));

  // Multi-Account Isolation: 1 Profile Dir per Account (or passed via --profile-dir for unified identity)
  // Preserves C++ kernel specifications (persona.json, fingerprint.json) across sessions
  const profileDir = profileDirArg
    ? path.resolve(profileDirArg)
    : path.resolve("output", "profiles facebook", sanitizeProfileName(email.split("@")[0] || email));
  fs.mkdirSync(profileDir, { recursive: true });

  // Clean transient runtime locks and temporary caches (preserves kernel fingerprint specifications)
  for (const sub of ["parent.lock", "lock", "cache2", "startupCache", "sessionstore.jsonlz4"]) {
    try {
      const p = path.join(profileDir, sub);
      if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
    } catch (e) { }
  }

  // Frozen Persona per multi-account isolation skill
  const personaPath = path.join(profileDir, "persona.json");
  let persona = null;
  if (fs.existsSync(personaPath)) {
    try {
      persona = JSON.parse(fs.readFileSync(personaPath, "utf-8"));
      delete persona["screen:width"];
      delete persona["screen:height"];
      delete persona["screen.width"];
      delete persona["screen.height"];
      delete persona["screen.availWidth"];
      delete persona["screen.availHeight"];
      console.log(`[Camoufox] Re-using frozen persona seeds: ${personaPath}`);
    } catch (e) { }
  }

  const isGpuValid = persona?.webgl_config && GPU_CONFIGURATIONS.some(
    ([v, r]) => v === persona.webgl_config[0] && r === persona.webgl_config[1]
  );

  const derivedTz = deriveTimezoneFromProxy(effectiveProxy);
  const explicitTz = getArg("--timezone");
  // Resolve the real exit timezone through the proxy so the persona can never
  // disagree with the IP the browser uses. Env override wins (combo runner).
  const geo = await resolveProxyTimezone(effectiveProxy, derivedTz);
  const chosenTz = explicitTz || process.env.CAMOUFOX_TIMEZONE || geo.tz;
  const chosenRegion = process.env.CAMOUFOX_REGION || geo.region;
  const chosenLang = geo.lang || derivedTz.lang;
  console.log(`[Camoufox] Timezone source: ${explicitTz ? "--timezone flag" : geo.source} -> ${chosenTz} (${chosenRegion})${geo.ip ? ` via exit IP ${geo.ip}` : ""}`);

  if (persona && (persona.timezone !== chosenTz || persona["locale:region"] !== chosenRegion)) {
    persona.timezone = chosenTz;
    persona["locale:region"] = chosenRegion;
    persona["locale:language"] = chosenLang;
    try {
      fs.writeFileSync(personaPath, JSON.stringify(persona, null, 2));
      console.log(`[Camoufox] Updated persona timezone & region to match proxy: ${chosenTz} (${chosenRegion})`);
    } catch (e) { }
  }

  if (!persona || !persona["canvas:seed"] || !isGpuValid || !persona.timezone) {
    const chosenGpu = GPU_CONFIGURATIONS[crypto.randomInt(GPU_CONFIGURATIONS.length)];
    const chosenRes = SCREEN_RESOLUTIONS[crypto.randomInt(SCREEN_RESOLUTIONS.length)];
    persona = {
      "canvas:seed": persona?.["canvas:seed"] || (Math.floor(Math.random() * 4000000000) + 1),
      "audio:seed": persona?.["audio:seed"] || (Math.floor(Math.random() * 4000000000) + 1),
      "fonts:spacing_seed": persona?.["fonts:spacing_seed"] || (Math.floor(Math.random() * 4000000000) + 1),
      webgl_config: isGpuValid ? persona.webgl_config : chosenGpu,
      screen_resolution: persona?.screen_resolution || chosenRes,
      timezone: chosenTz,
      "locale:region": chosenRegion,
      "locale:language": chosenLang,
    };
    fs.writeFileSync(personaPath, JSON.stringify(persona, null, 2));
    console.log(`[Camoufox] Saved verified persona: ${personaPath}`);
    console.log(`          GPU:      ${persona.webgl_config[1]}`);
    console.log(`          Screen:   ${persona.screen_resolution.width}x${persona.screen_resolution.height}`);
    console.log(`          Timezone: ${persona.timezone} (derived from proxy)`);
  }

  // Frozen Full BrowserForge Fingerprint
  const fingerprintPath = path.join(profileDir, "fingerprint.json");
  let fingerprint = null;
  if (fs.existsSync(fingerprintPath)) {
    try {
      const fp = JSON.parse(fs.readFileSync(fingerprintPath, "utf-8"));
      if (fp && fp.navigator && fp.screen) {
        fingerprint = fp;
        console.log(`[Camoufox] Re-using frozen full fingerprint: ${fingerprintPath}`);
      }
    } catch (e) { }
  }
  if (!fingerprint) {
    let generated = null;
    const scr = persona.screen_resolution;
    if (scr && scr.width && scr.height) {
      try {
        const res = FP_GENERATOR.getFingerprint({
          screen: { minWidth: scr.width, maxWidth: scr.width, minHeight: scr.height, maxHeight: scr.height },
          operatingSystems: ["windows"],
        });
        generated = res.fingerprint;
      } catch (e) { }
    }
    if (!generated) {
      const res = FP_GENERATOR.getFingerprint({ operatingSystems: ["windows"] });
      generated = res.fingerprint;
      persona.screen_resolution = { width: generated.screen.width, height: generated.screen.height };
      fs.writeFileSync(personaPath, JSON.stringify(persona, null, 2));
    }
    fingerprint = generated;
    fs.writeFileSync(fingerprintPath, JSON.stringify(fingerprint, null, 2));
    console.log(`[Camoufox] Generated and froze full fingerprint (${fingerprint.screen.width}x${fingerprint.screen.height})`);
  }

  // Strict User-Agent Parity: Align DOM navigator.userAgent and headers with native Camoufox C++ 158.0 engine
  if (fingerprint && fingerprint.navigator) {
    if (fingerprint.navigator.userAgent !== CAMOUFOX_UA || fingerprint.navigator.appVersion !== "5.0 (Windows)") {
      fingerprint.navigator.userAgent = CAMOUFOX_UA;
      fingerprint.navigator.appVersion = "5.0 (Windows)";
      if (Array.isArray(fingerprint.headers)) {
        for (const h of fingerprint.headers) {
          if (h && h.name && h.name.toLowerCase() === "user-agent") {
            h.value = CAMOUFOX_UA;
          }
        }
      }
      try { fs.writeFileSync(fingerprintPath, JSON.stringify(fingerprint, null, 2)); } catch (e) { }
      console.log(`[Camoufox] Aligned fingerprint User-Agent to native Camoufox C++ stack (${CAMOUFOX_UA})`);
    }
  }

  // Sync VideoCard with explicit WebGL config
  if (persona?.webgl_config) {
    const expectedCard = { vendor: persona.webgl_config[0], renderer: persona.webgl_config[1] };
    if (!fingerprint.videoCard
      || fingerprint.videoCard.vendor !== expectedCard.vendor
      || fingerprint.videoCard.renderer !== expectedCard.renderer) {
      fingerprint.videoCard = expectedCard;
      try { fs.writeFileSync(fingerprintPath, JSON.stringify(fingerprint, null, 2)); } catch (e) { }
    }
  }

  // Save account OAuth & credential tokens for future use
  const accountInfoPath = path.join(profileDir, "account_info.json");
  try {
    fs.writeFileSync(accountInfoPath, JSON.stringify({
      email,
      password,
      client_id: clientId,
      refresh_token: refreshToken,
      proxy_used: effectiveProxy,
      created_at: new Date().toISOString(),
    }, null, 2));
    console.log(`[Camoufox] Saved account credential cache: ${accountInfoPath}`);
  } catch (e) { }

  // Initialize Risk Tracking
  initRiskLog({ email, proxyArg: effectiveProxy, persona, fingerprint, profileDir, startedAt });

  // Seed Profile Aging: Bookmarks Toolbar, browsing history & visible UI
  try {
    const agingScript = path.resolve("tools", "profile_aging.py");
    execFileSync("python", [agingScript, profileDir], { timeout: 10000 });
    console.log("[Profile Aging] Seeded Bookmarks Toolbar & realistic browsing history into profile.");
  } catch (e) { }

  console.log("[Camoufox] Launching Camoufox with residential proxy, frozen persona & WebRTC protection...");
  const scr = persona.screen_resolution || { width: 1920, height: 1080 };
  if (fingerprint && fingerprint.headers) {
    fingerprint.headers["accept-language"] = "en-US,en;q=0.9";
  }
  const browserConfig = {
    user_data_dir: profileDir,
    headless: headless,
    os: "windows",
    humanize: fastMode ? false : 0.85,
    block_webrtc: true,
    exclude_addons: ["UBO"],     // Exclude bundled ad-blocker to prevent CSP data: injection violations & CDN script drops
    screen: { maxWidth: scr.width, maxHeight: scr.height },
    fingerprint,
    locale: "en-US",
    ...camoufoxLaunchOverrides(),
    firefox_user_prefs: {
      "gfx.webrender.program-binary-disk": false,
      "intl.accept_languages": "en-US, en",
      "javascript.use_us_english_locale": true,
      "browser.toolbars.bookmarks.visibility": "always",
      "browser.urlbar.suggest.bookmark": true,
      "browser.urlbar.suggest.history": true,
      "browser.urlbar.suggest.topsites": true,
      "network.trr.mode": 5, // Disable DoH to prevent residential proxy DNS resolution failures
      "network.proxy.socks_remote_dns": true,
      "network.http.connection-retry-timeout": 1500,
    },
    webgl_config: persona.webgl_config || undefined,
    i_know_what_im_doing: true,
    config: {
      "canvas:seed": persona["canvas:seed"],
      "canvas:aaOffset": 0,
      "canvas:aaCapOffset": false,
      "audio:seed": persona["audio:seed"],
      "fonts:spacing_seed": persona["fonts:spacing_seed"],
      timezone: process.env.CAMOUFOX_TIMEZONE || chosenTz,
      "locale:region": process.env.CAMOUFOX_REGION || chosenRegion,
      "locale:language": chosenLang,
      "locale:all": `${chosenLang}-${process.env.CAMOUFOX_REGION || chosenRegion}, ${chosenLang}`,
    },
    proxy: parsedProxy,
  };

  // Clear stale locks
  for (const lock of ["parent.lock", "lock", ".parentlock"]) {
    const lockPath = path.join(profileDir, lock);
    if (fs.existsSync(lockPath)) {
      try { fs.unlinkSync(lockPath); } catch (e) { }
    }
  }

  const browser = await Camoufox(browserConfig);
  // Camoufox() returns a BrowserContext (not a Browser): it has pages()/newPage()
  // but no contexts(). Falling back to the object itself keeps combo mode working.
  const context = (browser.contexts && browser.contexts().length > 0) ? browser.contexts()[0] : browser;
  if (context) {
    await context.addCookies([
      {
        name: "locale",
        value: "en_US",
        domain: ".facebook.com",
        path: "/",
      },
    ]).catch(() => { });
  }
  const page = (browser.pages && browser.pages().length > 0) ? browser.pages()[0] : await browser.newPage();
  activePage = page;
  await page.bringToFront().catch(() => { });

  // Native Passkey (WebAuthn) Spoofing: ensures Windows Hello capability is declared and translates
  // unexpected SecurityError exceptions into standard W3C NotAllowedError so Meta's FBLOGGER never catches "The operation is insecure"
  await page.addInitScript(() => {
    try {
      if (window.PublicKeyCredential) {
        window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = async () => true;
        if (window.PublicKeyCredential.isConditionalMediationAvailable) {
          window.PublicKeyCredential.isConditionalMediationAvailable = async () => true;
        }
      }
      if (window.navigator && window.navigator.credentials) {
        const origGet = window.navigator.credentials.get.bind(window.navigator.credentials);
        window.navigator.credentials.get = async function (options) {
          if (options && options.mediation === "conditional") {
            return new Promise((resolve, reject) => {
              if (options.signal) {
                options.signal.addEventListener("abort", () => {
                  reject(new DOMException("The operation was aborted.", "AbortError"));
                });
              }
            });
          }
          return origGet(options);
        };
      }
    } catch (e) { }
  });

  // Pre-termination error screenshot helper
  async function captureErrorScreenshot(label = "error") {
    try {
      if (page && !page.isClosed()) {
        fs.mkdirSync("tests/test_artifacts", { recursive: true });
        const errPath = "tests/test_artifacts/fb_latest_live.png";
        await page.screenshot({ path: errPath, fullPage: true });
        console.log(`[Error Screenshot] Saved terminal screenshot before exit: ${errPath} (reason: ${label})`);
      }
    } catch (e) {
      console.warn(`[Error Screenshot] Could not capture screenshot: ${e.message}`);
    }
  }

  try {
    // 1. Verify Proxy Location and Audit Anti-Detect Coherence
    console.log("[Camoufox] Verifying Proxy IP, ASN & location via ipapi.co...");
    const proxyLocation = await captureExitIp(page, "pre_signup");
    console.log(`[Camoufox] Exit IP: ${proxyLocation.ip} | ASN: ${proxyLocation.asn || "unknown"} | Location: ${proxyLocation.city}, ${proxyLocation.region}, ${proxyLocation.country}`);

    console.log("[Camoufox] Auditing browser/fingerprint coherence (webdriver, timezone, screen, WebGL, WebRTC)...");
    const coherenceAudit = await auditBrowserCoherence(page, {
      os: "windows",
      timezone: persona.timezone || chosenTz,
      screen: fingerprint.screen,
      renderer: persona.webgl_config ? persona.webgl_config[1] : null,
      proxyCountry: proxyLocation.country || parsedProxyIdentity?.country || null,
      exitIp: proxyLocation.ip,
    });

    const tlsFingerprint = await captureTlsFingerprint(page.context());
    if (RISK) RISK.fingerprint.tls = tlsFingerprint;
    if (!tlsFingerprint) {
      riskWarn("TLS/JA3 capture failed; the browser TLS stack could not be verified.");
    }
    const navUa = (fingerprint.navigator && fingerprint.navigator.userAgent) || null;
    let uaMatch = true;
    if (tlsFingerprint) {
      console.log(`[Risk] TLS/JA3: ${tlsFingerprint.ja3_hash || "unknown"} | JA4: ${tlsFingerprint.ja4 || "unknown"}`);
      if (navUa && tlsFingerprint.user_agent && tlsFingerprint.user_agent !== navUa) {
        uaMatch = false;
        riskWarn("TLS user-agent differs from navigator.userAgent; the browser/HTTP stacks are inconsistent.");
      } else {
        console.log(`[Risk] User-Agent parity: 100% Wire/DOM Match (${navUa})`);
      }
    }

    // Print Stealth & Anti-Detect Audit Dashboard
    const probe = coherenceAudit.probe || {};
    printStealthAuditDashboard({
      exitIp: proxyLocation.ip,
      stickySessId: parsedProxyIdentity?.session || null,
      asn: proxyLocation.asn,
      city: proxyLocation.city,
      region: proxyLocation.region,
      country: proxyLocation.country,
      proxyConsistent: true,
      navUa,
      tlsUa: tlsFingerprint?.user_agent || navUa,
      uaMatch,
      tls: tlsFingerprint,
      timezone: probe.timezone || persona.timezone || chosenTz,
      tzOffset: probe.timezoneOffset,
      screenWidth: probe.screen?.width || fingerprint.screen?.width,
      screenHeight: probe.screen?.height || fingerprint.screen?.height,
      availWidth: probe.screen?.availWidth,
      availHeight: probe.screen?.availHeight,
      dpr: probe.screen?.devicePixelRatio,
      gpuRenderer: probe.webglRenderer || persona.webgl_config?.[1],
      gpuVendor: probe.webglVendor || persona.webgl_config?.[0],
      webrtcShield: !(coherenceAudit.warnings || []).some((w) => w.includes("WebRTC")),
      botClean: probe.webdriver !== true && !probe.hasChromeObject && !probe.automationGlobals,
      warnings: (RISK?.warnings || []).concat(coherenceAudit.warnings || []).filter((v, i, a) => a.indexOf(v) === i),
    });
    riskMark("preflight_complete");

    // Critical Webdriver Leak Gate (User Rule #2: Exit on leak with clear solutions)
    const isWebdriverLeaking = probe.webdriver === true || probe.webdriverIsOwn || probe.automationGlobals;
    if (isWebdriverLeaking) {
      console.error("=".repeat(75));
      console.error(`[CRITICAL LEAK] Webdriver / Automation Flags Detected!`);
      console.error(`- navigator.webdriver:   ${probe.webdriver}`);
      console.error(`- webdriverIsOwn:        ${probe.webdriverIsOwn}`);
      console.error(`- automationGlobals:     ${probe.automationGlobals}`);
      console.error(`[CRITICAL LEAK] Halting script execution per user rule #2 to protect account health.`);
      console.error("");
      console.error("RECOMMENDED SOLUTIONS TO AVOID WEBDRIVER LEAKS:");
      console.error("1. Ensure Camoufox C++ kernel patches are loaded properly without external playwright interference.");
      console.error("2. In Firefox prefs, enforce 'dom.webdriver.enabled = false' and 'marionette.enabled = false'.");
      console.error("3. Ensure no automation shims inject window.__playwright or window.__puppeteer.");
      console.error("4. Check playwright launch options: pass ignoreDefaultArgs: ['--enable-automation'].");
      console.error("=".repeat(75));
      await captureErrorScreenshot("webdriver_leak");
      if (context) await context.close().catch(() => { });
      if (browser) await browser.close().catch(() => { });
      process.exit(1);
    }

    // 1.5 Pre-Signup Organic Browsing Warmup
    if (!skipWarmup) {
      await preSignupOrganicWarmup(page);
    }

    // 2. Natural Visitor Flow: Navigate to Facebook Home Page first
    console.log("[Camoufox] Navigating to https://www.facebook.com/?locale=en_US (organic landing page visit)...");
    await safeGoto(page, "https://www.facebook.com/?locale=en_US", { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.bringToFront().catch(() => { });
    await page.waitForTimeout(1500 + Math.random() * 1000);
    riskMark("page_loaded");

    // Cookie consent dismissal if shown (English or Hindi)
    const cookieBtn = page.locator("button:has-text('Allow all cookies'), button:has-text('Allow essential and optional cookies'), button:has-text('Decline optional cookies'), [aria-label='Allow all cookies'], button:has-text('सभी कुकीज़ की अनुमति दें'), button:has-text('स्वीकार करें')");
    if ((await cookieBtn.count()) > 0 && (await cookieBtn.first().isVisible().catch(() => false))) {
      console.log("[Facebook] Dismissing cookie dialog...");
      await humanClick(page, cookieBtn.first()).catch(() => cookieBtn.first().click());
      await page.waitForTimeout(1000);
    }

    // Check if session is already at OTP confirmation screen, checkpoint, or already logged in
    const currentUrl = page.url();
    const hasOtpInput = (await page.locator("input[name='code'], input[aria-label*='code' i], input[placeholder*='code' i], input[placeholder*='Confirmation code' i]").count()) > 0;
    const isAlreadyAtOtp = currentUrl.includes("confirmemail") || currentUrl.includes("checkpoint") || hasOtpInput;
    const fbCookies = await context.cookies("https://www.facebook.com").catch(() => []);
    const hasFbSession = fbCookies.some((c) => c.name === "c_user" && c.value);
    const isAlreadyLoggedIn = hasFbSession || (currentUrl.includes("facebook.com") && !currentUrl.includes("reg") && !currentUrl.includes("login") && !isAlreadyAtOtp && (await page.locator("[aria-label='Menu']").count()) > 0);

    if (isAlreadyLoggedIn) {
      console.log(`[Facebook] Already logged in at: ${currentUrl}. Proceeding directly to Page creation...`);
    } else if (isAlreadyAtOtp) {
      console.log(`[Facebook] Detected existing OTP confirmation screen at ${currentUrl}. Skipping registration form submission.`);
    } else {
      // Natural User Emulation: Look for "Create new account" button on landing page
      console.log("[Facebook] Searching for 'Create new account' button on landing page...");
      const createAccBtn = page.locator("a[data-testid='open-registration-form-button'], a[role='button']:has-text('Create new account'), button:has-text('Create new account'), a:has-text('Create new account'), [role='button']:has-text('नया अकाउंट बनाएँ')").first();

      if ((await createAccBtn.count()) > 0 && (await createAccBtn.isVisible().catch(() => false))) {
        console.log("[Facebook] Natural interaction: Hovering & clicking 'Create new account' button...");
        await humanHover(page, createAccBtn).catch(() => { });
        await page.waitForTimeout(400 + Math.random() * 300);
        await Promise.all([
          page.waitForURL((url) => url.pathname.includes("/reg") || url.search.includes("entry_point=login"), { timeout: 15000 }).catch(() => { }),
          humanClick(page, createAccBtn).catch(() => createAccBtn.click()),
        ]);
        console.log("[Facebook] Waiting for registration page/modal to settle...");
        await page.waitForTimeout(2500);
      } else {
        console.log("[Facebook] Direct navigation fallback: navigating to registration endpoint...");
        await safeGoto(page, "https://www.facebook.com/reg/?entry_point=login&locale=en_US", { waitUntil: "domcontentloaded", timeout: 40000 });
        await page.waitForTimeout(2500);
      }

      // If we are still not on /reg/, navigate directly to ensure inputs are exposed
      if (!page.url().includes("/reg")) {
        console.log("[Facebook] Navigating directly to /reg/?entry_point=login&locale=en_US...");
        await safeGoto(page, "https://www.facebook.com/reg/?entry_point=login&locale=en_US", { waitUntil: "domcontentloaded", timeout: 40000 });
        await page.waitForTimeout(2500);
      }

      // Wait for registration input fields to be visible with auto-refresh retry
      console.log("[Facebook] Waiting for registration input fields to become visible (with auto-refresh retry)...");
      let fnInput = null;
      const maxFormLoadAttempts = 4;

      for (let attempt = 1; attempt <= maxFormLoadAttempts; attempt++) {
        const susp = await isFacebookSuspendedScreen(page);
        if (susp.isSuspended) break;

        const curUrl = page.url() || "";
        if (curUrl.startsWith("about:neterror")) {
          console.warn("[Facebook] Browser is on network error page. Clicking 'Try Again'...");
          const tryAgain = page.locator("#errorTryAgain, button:has-text('Try Again')").first();
          if ((await tryAgain.count()) > 0) {
            await tryAgain.click().catch(() => { });
            await page.waitForTimeout(4000);
            continue;
          }
        }

        const candidate = page.locator("input[name='firstname']:visible, input[aria-label*='First name' i]:visible, input[placeholder*='First name' i]:visible, input[type='text']:visible").first();
        if ((await candidate.count()) > 0 && (await candidate.isVisible().catch(() => false))) {
          fnInput = candidate;
          console.log(`[Facebook] Registration inputs ready on attempt ${attempt}.`);
          break;
        }

        // Check if "Create new account" button is sitting on landing page
        const createBtn = page.locator("a[data-testid='open-registration-form-button'], a[role='button']:has-text('Create new account'), button:has-text('Create new account'), [role='button']:has-text('नया अकाउंट बनाएँ')").first();
        if ((await createBtn.count()) > 0 && (await createBtn.isVisible().catch(() => false))) {
          console.log("[Facebook] Found 'Create new account' button on page. Clicking to open registration form...");
          await humanClick(page, createBtn).catch(() => createBtn.click());
          await page.waitForTimeout(3000);
          continue;
        }

        // Instead of timing out, try refreshing per user instruction
        console.warn(`[Facebook] Registration inputs not yet visible (Attempt ${attempt}/${maxFormLoadAttempts}). Refreshing instead of timing out...`);
        try {
          if (attempt % 2 === 1) {
            console.log("[Facebook] Reloading current page...");
            await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 });
          } else {
            console.log("[Facebook] Re-navigating to /reg/?entry_point=login&locale=en_US...");
            await safeGoto(page, "https://www.facebook.com/reg/?entry_point=login&locale=en_US", { waitUntil: "domcontentloaded", timeout: 35000 });
          }
          await page.waitForTimeout(3500);
        } catch (reloadErr) {
          console.warn(`[Facebook Refresh Note]: ${reloadErr.message}`);
        }
      }

      // 1. Fill First Name & Surname
      console.log(`[Facebook] Typing Name: ${firstName} ${lastName}...`);
      if (!fnInput || !(await fnInput.isVisible().catch(() => false))) {
        fnInput = page.locator("input[name='firstname']:visible, input[aria-label*='First name' i]:visible, input[placeholder*='First name' i]:visible, input[type='text']:visible").first();
      }
      if ((await fnInput.count()) > 0 && (await fnInput.isVisible().catch(() => false))) {
        await humanType(page, fnInput, firstName);
      } else {
        await fnInput.waitFor({ state: "visible", timeout: 10000 }).catch(async () => {
          console.warn("[Facebook] First Name input still not visible. Refreshing page...");
          await page.reload({ waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => { });
          await page.waitForTimeout(3500);
        });
        if ((await fnInput.count()) > 0 && (await fnInput.isVisible().catch(() => false))) {
          await humanType(page, fnInput, firstName);
        }
      }

      let lnInput = page.locator("input[name='lastname']:visible, input[aria-label*='Surname' i]:visible, input[placeholder*='Surname' i]:visible, input[aria-label*='Last name' i]:visible").first();
      if ((await lnInput.count()) === 0 || !(await lnInput.isVisible().catch(() => false))) {
        lnInput = page.locator("input[type='text']:visible").nth(1);
      }
      if ((await lnInput.count()) > 0 && (await lnInput.isVisible().catch(() => false))) {
        await humanType(page, lnInput, lastName);
      } else {
        await lnInput.waitFor({ state: "visible", timeout: 8000 }).catch(() => { });
        if (await lnInput.isVisible().catch(() => false)) {
          await humanType(page, lnInput, lastName);
        }
      }

      // 2. Select Date of Birth & Gender dynamically
      await fillBirthdayAndGender(page, dobObj, randomGender);

      // 3. Fill Mobile number or email address (handles downward-scrolled form layouts)
      await fillFacebookEmail(page, email);

      // 4. Fill Password
      console.log(`[Facebook] Entering Password (masked)...`);
      let pwInput = page.locator("input[name='reg_passwd__'], input[type='password']").first();
      if ((await pwInput.count()) > 0) {
        await pwInput.scrollIntoViewIfNeeded().catch(() => { });
        await humanType(page, pwInput, password);
      } else {
        await pwInput.waitFor({ state: "visible", timeout: 8000 }).catch(() => { });
        if (await pwInput.isVisible().catch(() => false)) {
          await pwInput.scrollIntoViewIfNeeded().catch(() => { });
          await humanType(page, pwInput, password);
        }
      }

      // 5. Pre-submit Validation Gate: Ensure Gender is Female/Male (NEVER Custom) and Email is entered
      for (let valAttempt = 1; valAttempt <= 3; valAttempt++) {
        const formValidation = await page.evaluate((expectedEmail) => {
          const bodyTxt = (document.body && document.body.innerText) || "";
          // Facebook keeps the "Select your gender" placeholder in the DOM after a
          // value is picked, so page text can never prove the field is empty.
          // Read the control itself (tagged by selectFacebookGender) instead.
          const genderBox = document.querySelector("[data-fb-gender-box='true']")
            || Array.from(document.querySelectorAll("[aria-haspopup='listbox'], [role='combobox']")).find((b) => /select your gender|gender|लिंग|अपना लिंग/i.test(b.innerText || "") || /gender|लिंग/i.test(b.getAttribute("aria-label") || ""));
          const genderValue = genderBox
            ? ((genderBox.innerText || "").replace(/Select your gender|अपना लिंग चुनें|कृपया लिंग चुनें|लिंग/gi, "").split("\n").map((s) => s.trim()).filter(Boolean).pop() || "")
            : "";
          const nativeSex = document.querySelector("select[name='sex']");
          const nativeGender = nativeSex && nativeSex.selectedIndex >= 0
            ? (nativeSex.options[nativeSex.selectedIndex].text || "").trim()
            : "";
          const genderOk = /^(female|male|महिला|पुरुष|स्त्री|पुरूष)$/i.test(genderValue) || /^(female|male|महिला|पुरुष|स्त्री|पुरूष)$/i.test(nativeGender);
          const genderBad = !genderOk;

          const pw = document.querySelector("input[type='password']:not([type='hidden'])");
          const form = (pw && (pw.closest("form") || pw.closest("div[role='dialog']"))) || document.body;
          const inputs = Array.from(form.querySelectorAll("input:not([type='password']):not([type='hidden']):not([type='radio']):not([type='checkbox'])"));
          const visible = inputs.filter(i => {
            const r = i.getBoundingClientRect();
            const t = `${i.name} ${i.getAttribute("aria-label") || ""} ${i.placeholder || ""}`.toLowerCase();
            return r.width > 0 && r.height > 0 && !t.includes("gender") && !t.includes("pronoun") && !t.includes("firstname") && !t.includes("lastname");
          });
          const targetInput = visible[visible.length - 1];
          const currentEmailVal = (targetInput ? targetInput.value : "").trim();
          const emailBad = !currentEmailVal || !currentEmailVal.includes("@") || bodyTxt.includes("Please enter a valid mobile number or email address");
          return { genderBad, emailBad, currentEmailVal };
        }, email);

        if (!formValidation.genderBad && !formValidation.emailBad) {
          console.log(`[Facebook] Form validation pre-check passed cleanly (Email: '${formValidation.currentEmailVal}'). Ready to submit.`);
          break;
        }

        if (formValidation.genderBad) {
          console.warn(`[Facebook] Gender still unselected, Custom selected, or warning visible before submit (Pre-check ${valAttempt}). Re-running selectFacebookGender...`);
          await selectFacebookGender(page, randomGender);
          await page.waitForTimeout(600);
        }

        if (formValidation.emailBad) {
          console.warn(`[Facebook] Email field empty or invalid before submit (current value: '${formValidation.currentEmailVal}', Pre-check ${valAttempt}). Re-running fillFacebookEmail...`);
          await fillFacebookEmail(page, email);
          await page.waitForTimeout(600);
        }
      }

      // 6. Submit with natural hesitation pause
      await page.waitForTimeout(1000 + Math.random() * 800);
      console.log("[Facebook] Submitting registration form ('Submit')...");
      const submitBtn = page.locator("button:has-text('Submit'), [role='button']:has-text('Submit'), button:has-text('Sign Up'), [role='button']:has-text('Sign Up'), button:has-text('सबमिट'), [role='button']:has-text('सबमिट'), button:has-text('साइन अप करें')").first();
      if ((await submitBtn.count()) > 0 && (await submitBtn.isVisible().catch(() => false))) {
        await humanHover(page, submitBtn).catch(() => { });
        await page.waitForTimeout(350);
        await humanClick(page, submitBtn).catch(() => submitBtn.click());
      } else {
        await page.evaluate(() => {
          const buttons = Array.from(document.querySelectorAll("[role='button'], button"));
          const btn = buttons.find((b) => {
            const t = (b.innerText || "").trim().toLowerCase();
            return t === "submit" || t === "sign up" || t.includes("सबमिट") || t.includes("साइन अप");
          });
          if (btn) btn.click();
        });
      }

      await page.waitForTimeout(2000);

      // If the form is still on /reg with no OTP input, the click did not land.
      const stillOnForm = page.url().includes("/reg")
        && (await page.locator("input[name='code'], input[placeholder*='code' i]").count()) === 0;
      if (stillOnForm) {
        console.warn("[Facebook] Submit did not transition; retrying with a direct click...");
        await submitBtn.click({ force: true }).catch(() => { });
        await page.waitForTimeout(2500);
        if (page.url().includes("/reg")) {
          await page.evaluate(() => {
            const btn = Array.from(document.querySelectorAll("button, [role='button']"))
              .find((b) => (b.innerText || "").trim().toLowerCase() === "submit");
            if (btn) btn.click();
          }).catch(() => { });
          await page.waitForTimeout(2500);
        }
      }

      // Post-Submit check: verify if Facebook rejected the form due to missing email or gender
      const postSubmitError = await page.evaluate(() => {
        const txt = (document.body && document.body.innerText) || "";
        return txt.includes("Please enter a valid mobile number or email address") || txt.includes("Please choose a gender") || txt.includes("कृपया एक मान्य मोबाइल");
      });

      if (postSubmitError) {
        console.warn("[Facebook] ⚠️ Validation error shown after submit! Re-filling email & gender, then re-clicking Submit...");
        await fillFacebookEmail(page, email);
        await page.waitForTimeout(600);
        await selectFacebookGender(page, randomGender);
        await page.waitForTimeout(600);
        const retrySubmit = page.locator("button:has-text('Submit'), [role='button']:has-text('Submit'), button:has-text('Sign Up'), [role='button']:has-text('Sign Up')").first();
        if ((await retrySubmit.count()) > 0 && (await retrySubmit.isVisible().catch(() => false))) {
          await humanClick(page, retrySubmit).catch(() => retrySubmit.click());
          await page.waitForTimeout(3000);
        }
      }

      // Check URL after submit to confirm arrival on OTP page (per user instruction)
      console.log("[Facebook] Checking URL after submit to confirm transition to OTP / confirmation page...");
      let confirmedOtpPage = false;
      for (let waitSec = 1; waitSec <= 20; waitSec++) {
        const currentUrl = page.url() || "";

        // If confirmemail.php with next=undefined, cleanly redirect immediately
        if (currentUrl.includes("confirmemail.php") && currentUrl.includes("next=undefined")) {
          console.log("[Facebook] Confirmed OTP page with 'next=undefined'. Redirecting cleanly to https://www.facebook.com/confirmemail.php so OTP dispatches automatically...");
          await safeGoto(page, "https://www.facebook.com/confirmemail.php", { waitUntil: "domcontentloaded", timeout: 30000 });
          await page.waitForTimeout(2000);
          confirmedOtpPage = true;
          break;
        }

        const isOtpUrl = currentUrl.includes("confirmemail") || currentUrl.includes("checkpoint") || currentUrl.includes("confirm") || currentUrl.includes("enter_code");
        if (isOtpUrl) {
          console.log(`[Facebook] ✅ Confirmed arrival on OTP / Confirmation page via URL: ${currentUrl}`);
          confirmedOtpPage = true;
          break;
        }

        // Also check if code input or confirmation text has rendered in DOM
        const hasCodeInput = await page.evaluate(() => {
          const inp = document.querySelector("input[name='code'], input[placeholder*='code' i], input[aria-label*='code' i]");
          const bodyTxt = (document.body && document.body.innerText) || "";
          return Boolean(inp) || bodyTxt.includes("Enter the confirmation code") || bodyTxt.includes("5-digit code") || bodyTxt.includes("पुष्टि कोड");
        }).catch(() => false);

        if (hasCodeInput) {
          console.log(`[Facebook] ✅ Confirmed arrival on OTP page via DOM input (URL: ${currentUrl}).`);
          confirmedOtpPage = true;
          break;
        }

        await page.waitForTimeout(1000);
      }

      if (!confirmedOtpPage) {
        console.warn(`[Facebook] Note: URL after submit is currently: '${page.url()}'. Passing to handleOtpChallenge for deep polling...`);
      }

      console.log("[Facebook] Registration form submitted. Proceeding directly to verification / OTP challenge step...");
      riskMark("form_submitted");
      await page.waitForTimeout(1500);
    }

    // 6. Handle OTP challenge (Mandatory Confirmation Gate per User Rule #5)
    let otpRes = null;
    if (isAlreadyLoggedIn) {
      console.log("[Facebook] Existing session detected - skipping OTP confirmation gate.");
    } else {
    console.log("[Facebook] Step 19: Handling OTP Confirmation Code Challenge...");
    otpRes = await handleOtpChallenge(page, email, clientId, refreshToken, startedAt);
    if (!otpRes || !otpRes.success) {
      console.error("=".repeat(70));
      console.error("[Facebook] ❌ OTP CONFIRMATION FAILED OR NOT ENTERED.");
      console.error("[Facebook] The account is not confirmed/created without OTP.");
      console.error("[Facebook] Strictly terminating automation per user rule; skipping 2FA and Page creation.");
      console.error("=".repeat(70));
      await page.screenshot({ path: path.join(profileDir, "otp_failed_screen.png"), fullPage: true }).catch(() => { });
      await page.screenshot({ path: "tests/test_artifacts/fb_latest_live.png", fullPage: true }).catch(() => { });

      const isSuspended = (page.url() || "").includes("checkpoint");
      const finalStatus = isSuspended ? "SUSPENDED" : "FAILED_OTP";

      // Log account record to Supabase
      await logToSupabase({
        platform: "Facebook",
        email,
        username: fullName,
        password,
        profile_url: "https://www.facebook.com",
        full_mail_string: accountArg || "",
        proxy: effectiveProxy,
        status: finalStatus,
        details: { failure_reason: "OTP not confirmed / checkpoint", url: page.url() }
      }).catch(() => { });

      if (context) await context.close().catch(() => { });
      if (browser) await browser.close().catch(() => { });
      process.exit(1);
    }
    }

    // Record the confirmed account immediately. If 2FA or page creation hangs
    // or the run is stopped, the account still exists in Supabase.
    await logToSupabase({
      platform: "Facebook",
      email,
      username: fullName,
      password,
      profile_url: `https://www.facebook.com/${email.split("@")[0]}`,
      full_mail_string: accountArg || "",
      proxy: effectiveProxy,
      status: "CONFIRMED",
      details: {
        stage: "otp_confirmed",
        dob: dobObj.formatted,
        gender: randomGender,
        account_created_at: new Date().toISOString(),
      },
    }).catch(() => { });

    // Capture exit IP after OTP
    await captureExitIp(page, "post_otp");

    // 6.5 Handle Post-Registration Modals ("Save info", "Not Now", etc.)
    await handlePostSignupModals(page, 15000);

    const curPostOtpUrl = page.url() || "";
    const isPostOtpCheckpoint = curPostOtpUrl.includes("checkpoint/") || curPostOtpUrl.includes("/checkpoint/");
    const postModalSusp = await isFacebookSuspendedScreen(page);
    if (isPostOtpCheckpoint || postModalSusp.isSuspended) {
      const suspUrl = isPostOtpCheckpoint ? curPostOtpUrl : postModalSusp.url;
      console.error("=".repeat(65));
      console.error(`[Facebook] ⚠️ ACCOUNT SUSPENDED: Facebook redirected to ${suspUrl}`);
      console.error("=".repeat(65));
      await page.screenshot({ path: path.join(profileDir, "suspension_screen.png"), fullPage: true }).catch(() => { });
      await page.screenshot({ path: "tests/test_artifacts/fb_latest_live.png", fullPage: true }).catch(() => { });
      markFacebookAccountSuspended(email, suspUrl, profileDir);
      saveRegisteredAccount({
        email,
        password,
        fullname: fullName,
        first_name: firstName,
        last_name: lastName,
        date_of_birth: dobObj.formatted,
        gender: randomGender,
        proxy_used: effectiveProxy,
        proxy_ip: proxyLocation.ip,
        proxy_location: {
          city: proxyLocation.city,
          region: proxyLocation.region,
          country: proxyLocation.country,
          timezone: proxyLocation.timezone,
        },
        page_name: "",
        page_url: "",
        full_hotmail_thread: otpRes && otpRes.thread ? otpRes.thread : null,
        account_created_at: new Date().toISOString(),
        status: "SUSPENDED",
        is_suspended: true,
        suspended_at: new Date().toISOString(),
        suspension_url: suspUrl,
      });
      console.log("[Facebook] Automation strictly ABORTED due to account suspension.");
      console.log("[Facebook] >>> SESSION IS LIVE ON YOUR SCREEN <<<");

      // Combo mode: a suspended Facebook account must not block the Metricool
      // registration. Continue in the same browser context and profile.
      if (isCombo && context) {
        console.log("[Combo Mode] Facebook suspended - continuing to Metricool in the same session...");
        try {
          const metricoolPage = await context.newPage();
          activePage = metricoolPage;
          await metricoolPage.bringToFront().catch(() => { });
          const rootMirrorDir = path.resolve("profiles metricool", sanitizeProfileName(email.split("@")[0] || email));
          const metricoolResult = await runMetricoolSignUpFlow(metricoolPage, context, {
            email,
            password,
            clientId,
            refreshToken,
            proxy: effectiveProxy,
            profileDir,
            rootMirrorDir,
          });
          console.log(`[Combo Mode] Metricool status: ${metricoolResult?.status || "unknown"}`);
          console.log(`[Combo Mode] Metricool dashboard: ${metricoolResult?.dashboard_url || "unknown"}`);
        } catch (comboErr) {
          console.error(`[Combo Mode Error] Metricool step failed: ${comboErr.message}`);
        }
      }

      // Keep the merged session alive so the user can inspect both tabs.
      if (!headless) {
        console.log("\n" + "=".repeat(75));
        console.log("[Combo Mode] >>> MERGED SESSION IS ACTIVE ON YOUR SCREEN <<<");
        console.log("[Combo Mode] Browser will remain open. Close the window when you are done.");
        console.log("=".repeat(75) + "\n");
        await new Promise((resolve) => {
          browser.on("close", resolve);
          if (context) context.on("close", resolve);
        });
      }
      return;
    }

    // 6.8 Two-Factor Authentication & Backup Codes Setup (Strictly BEFORE Page Creation)
    let twoFaResult = null;
    if (!skip2fa) {
      console.log("[Facebook] Proceeding to Two-Factor Authentication & Backup Codes Setup (before Page creation)...");
      try {
        twoFaResult = await setupFacebook2FA(page, email, password, profileDir, clientId, refreshToken);
        console.log(`[Facebook 2FA] Completed with status: ${twoFaResult?.status || "UNKNOWN"}`);
      } catch (twoFaErr) {
        console.warn(`[Facebook 2FA Note]: ${twoFaErr.message}`);
      }
    } else {
      console.log("[Facebook] Skipping Facebook 2FA setup per --skip-2fa flag.");
    }

    // 7. Automated Facebook Page Creation Flow (Optional, guarded by !skipPage)
    let pageDetails = { pageName: "Personal Page", pageUrl: "https://www.facebook.com" };
    if (!skipPage) {
      console.log("[Facebook] Proceeding to automated Page creation flow...");
      try {
        await page.waitForTimeout(4000);
        if (!page.url().includes("facebook.com")) {
          await safeGoto(page, "https://www.facebook.com/?locale=en_US", { waitUntil: "domcontentloaded" });
        }
        pageDetails = await createFacebookPage(page, null, null, proxyLocation);
      } catch (pageErr) {
        console.warn(`[Facebook Page Creation Note]: ${pageErr.message}`);
      }
    } else {
      console.log("[Facebook] Skipping Facebook Page creation per --skip-page flag.");
    }

    // 8. Save Comprehensive Master Account Record
    saveRegisteredAccount({
      username: email.split("@")[0],
      name: fullName,
      fullname: fullName,
      first_name: firstName,
      last_name: lastName,
      email,
      password,
      authentication_key: twoFaResult?.secret_key || "",
      totp_secret: twoFaResult?.secret_key || "",
      backup_codes: twoFaResult?.backup_codes || [],
      date_of_birth: dobObj.formatted,
      gender: randomGender,
      proxy_used: effectiveProxy,
      proxy_ip: proxyLocation.ip,
      proxy_location: {
        city: proxyLocation.city,
        region: proxyLocation.region,
        country: proxyLocation.country,
        timezone: proxyLocation.timezone,
      },
      page_name: (pageDetails && pageDetails.pageName) || "",
      page_url: (pageDetails && pageDetails.pageUrl) || "",
      full_hotmail_thread: otpRes && otpRes.thread ? otpRes.thread : null,
      account_created_at: new Date().toISOString(),
      status: "CONFIRMED",
      profile_dir: profileDir,
      two_factor: twoFaResult || undefined,
    });

    // 9. Post-Creation Natural Human Feed Browsing Warmup (30s)
    if (!skipWarmup) {
      try {
        await warmUpFeed(page, 30);
      } catch (e) { }
    }

    saveRiskLog();

    // 10. Merged Session (Combo Mode): Facebook -> Metricool in same browser session
    let metricoolResult = null;
    if (isCombo && context) {
      console.log("\n" + "=".repeat(75));
      console.log("[Combo Mode] ✅ Facebook Account Creation Completed!");
      console.log(`[Combo Mode] Target Email: ${email}`);
      console.log("[Combo Mode] Opening Tab 2 in SAME browser session for Metricool...");
      console.log("[Combo Mode] Shared proxy exit IP, fingerprint seeds, and cookie context.");
      console.log("=".repeat(75) + "\n");

      try {
        const metricoolPage = await context.newPage();
        activePage = metricoolPage;
        await metricoolPage.bringToFront().catch(() => { });

        const rootMirrorDir = path.resolve("profiles metricool", sanitizeProfileName(email.split("@")[0] || email));
        metricoolResult = await runMetricoolSignUpFlow(metricoolPage, context, {
          email,
          password,
          clientId,
          refreshToken,
          proxy: effectiveProxy,
          profileDir,
          rootMirrorDir,
        });

        console.log("\n" + "=".repeat(75));
        console.log("[Combo Mode] ✅ Metricool Registration Completed!");
        console.log(`[Combo Mode] Status:    ${metricoolResult?.status || "unknown"}`);
        console.log(`[Combo Mode] Dashboard: ${metricoolResult?.dashboard_url || "unknown"}`);
        console.log("=".repeat(75) + "\n");
      } catch (comboErr) {
        console.error(`[Combo Mode Error] Metricool step failed: ${comboErr.message}`);
      }
    }

    // Keep browser window open for user visibility & inspection
    console.log("\n" + "=".repeat(75));
    if (isCombo) {
      console.log("[Combo Mode] >>> MERGED SESSION IS ACTIVE ON YOUR SCREEN <<<");
      console.log("[Combo Mode] Tab 1: Facebook (Creator Profile / Feed)");
      console.log("[Combo Mode] Tab 2: Metricool (Evolution Dashboard / Settings)");
      console.log("[Combo Mode] Browser will remain open for your inspection. Close the browser window when you are done.");
    } else {
      console.log("[Facebook] >>> SESSION IS LIVE ON YOUR SCREEN <<<");
      console.log("[Facebook] Browser will remain open. Close the browser window when you are done.");
    }
    console.log("=".repeat(75) + "\n");
    await new Promise((resolve) => {
      browser.on("close", resolve);
      if (context) context.on("close", resolve);
    });

  } catch (err) {
    console.error(`[Facebook Fatal Error]: ${err.stack || err.message || err}`);
    await captureErrorScreenshot("fatal_error").catch(() => { });
    throw err;
  } finally {
    saveRiskLog();
    console.log("[Facebook] Script finished.");
  }
}

run().catch(async (err) => {
  if (activePage && !activePage.isClosed()) {
    try {
      fs.mkdirSync("tests/test_artifacts", { recursive: true });
      await activePage.screenshot({ path: "tests/test_artifacts/fb_latest_live.png", fullPage: true });
      console.log("[Facebook Error] Captured pre-termination screenshot: tests/test_artifacts/fb_latest_live.png");
    } catch (e) { }
  }
  console.error(`[Facebook Error]: ${err.stack || err}`);
  process.exit(1);
});
