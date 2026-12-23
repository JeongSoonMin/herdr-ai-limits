import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, home, openOverlay, props, readTextFile, settings, setShared, shared, theme, window, writeTextFile } from "herdr";

// AI coding-agent usage limits for Claude Code, OpenAI Codex and Google
// Antigravity in one sidebar chip + detail dialog. Everything is READ-ONLY:
// credentials are discovered but never written to disk, shared state or logs.
//
// Data paths per provider:
//  - Claude:      OAuth access token from ~/.claude/.credentials.json or the
//                 macOS keychain ("Claude Code-credentials" / "Claude Code"),
//                 then GET api.anthropic.com/api/oauth/usage with the runtime
//                 fetch and a claude-code User-Agent (the endpoint rate-limits
//                 other UAs).
//  - Codex:       ~/.codex/auth.json tokens.access_token (+ account_id), or the
//                 keychain item "Codex Auth", then GET chatgpt.com/backend-api/
//                 wham/usage with Bearer + ChatGPT-Account-Id headers.
//  - Antigravity: the official `agy usage --json` CLI (Google-account sign-in;
//                 Gemini-API-key sign-ins cannot read quotas this way).

const CLAUDE_HOST = "api.anthropic.com";
const CLAUDE_USAGE_PATH = "/api/oauth/usage";
const OAUTH_BETA = "oauth-2025-04-20";
const CODEX_HOST = "chatgpt.com";
const CODEX_USAGE_PATH = "/backend-api/wham/usage";
const POLL_MS = 5 * 60_000;      // every 5 minutes: usage moves with activity, not ms-by-ms
const STALE_AFTER = 10 * 60_000; // numbers older than this get a "stale" mark
const PREFS_KEY = "ai-limits.enabled"; // shared-store key, mirrored in data/ai-limits/prefs.json
// Broadcast ping only — setShared re-renders every mounted copy of this mod.
// Snapshots themselves live in the module mirror + data/status.json, never here.
const STATUS_PING = ["ai-limits", "status"].join(".");
// Per-provider refresh spinner: a [ts, ids] ping in the shared store so the
// chip and the dialog show (and drop) spinners as each provider resolves.
const PENDING_KEY = ["ai-limits", "pending"].join(".");
const PENDING_TTL = 60_000;
const SPINNER_ICON = "mods/workspace-chrome/spinner.svg";
let pendingMirror = [];   // fallback when the shared store is unavailable
const KEEP_MISSING_MS = 30 * 60_000; // a failed poll keeps last known numbers this long
/** @type {Record<string, string>} */
const LABELS = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };
// registry order; also the row order in the dialog's provider switches
const ALL_IDS = ["claude", "codex", "antigravity"];

let UA_CACHE = null;      // module scope: one `claude --version` per source version
let lastStatus = null;    // module mirror so hot-reloaded copies render instantly
let dataFile = null;
try { dataFile = `${appHome()}/data/ai-limits/status.json`; } catch { /* no app home */ }
let prefsFile = null;
try { prefsFile = `${appHome()}/data/ai-limits/prefs.json`; } catch { /* no app home */ }
let lastWritten = null;   // CAS expected content for writeTextFile
let prefsLast = null;     // same CAS guard, for prefs.json

// --- provider on/off ("check this one or not") -------------------------------
// Two stores, same rule as agent-notify's prefs: the shared store so the sidebar
// chip and the dialog re-render the instant a switch flips, and prefs.json so a
// toggle survives a restart (the shared store has had keys drop under
// concurrent writes in this app). Only booleans for the three known ids are
// trusted; anything else is ignored instead of coerced, so a mangled key can
// never silently mute a provider.

/** @type {Record<string, boolean>} */
let prefs = { claude: true, codex: true, antigravity: true }; // all on until hydrated
// Hydration gate: the first probe of every kind waits for hydratePrefs so a
// provider the user switched off is never fetched on the startup tick (the
// documented contract: off means no API call, no keychain prompt).
let prefsReady = false;
async function waitForPrefs(cx) {
  // Bounded: hydration is local reads, so 10 s already means something is wrong.
  for (let i = 0; i < 200 && !prefsReady; i++) await cx.sleep(50);
}

// Only booleans for the three known ids count; partial maps are merged key by
// key against the disk backup, so a mangled or stale key can never silently
// mute a provider (an entry under an unknown key is ignored outright).
const sanitizePrefs = (v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  /** @type {Record<string, boolean>} */
  const out = {};
  let known = 0;
  for (const id of ALL_IDS) {
    if (typeof v[id] === "boolean") { out[id] = v[id]; known += 1; }
  }
  return known ? out : null;
};

const prefsBlob = () => ({
  claude: prefs.claude !== false,
  codex: prefs.codex !== false,
  antigravity: prefs.antigravity !== false,
});

function savePrefs(next) {
  prefs = { ...next };
  setShared(PREFS_KEY, prefsBlob());
  if (!prefsFile) return;
  const text = JSON.stringify(prefsBlob(), null, 1);
  Promise.resolve()
    .then(() => writeTextFile(prefsFile, text, prefsLast))
    .then(() => { prefsLast = text; })
    .catch(() => {
      // CAS mismatch (another copy wrote first): resync so the next save matches.
      readTextFile(prefsFile)
        .then((cur) => { prefsLast = cur ?? null; })
        .catch(() => {});
    });
}

function setProvider(id, on) {
  if (!ALL_IDS.includes(id)) return;
  savePrefs({ ...prefs, [id]: on });
}

// Broadcast which providers are mid-refresh; every mounted copy renders a
// spinner for them and drops it as each one resolves.
function setPending(ids) {
  pendingMirror = ids.slice();
  try { setShared(PENDING_KEY, [Date.now(), ids]); } catch { /* store unavailable */ }
}

function pendingSet() {
  let payload = null;
  try { payload = shared(PENDING_KEY); } catch { /* store unavailable */ }
  const fresh = Array.isArray(payload) && Date.now() - (payload[0] ?? 0) <= PENDING_TTL;
  const src = fresh ? payload[1] : pendingMirror;
  return new Set(Array.isArray(src) ? src.filter((id) => ALL_IDS.includes(id)) : []);
}

// Startup hydration: shared store first per key, disk backup fills the gaps.
async function hydratePrefs(cx) {
  let store = null;
  try { store = sanitizePrefs(shared(PREFS_KEY)); } catch { /* store unavailable */ }
  let file = null;
  if (prefsFile) {
    try {
      const t = await readTextFile(prefsFile);
      prefsLast = t ?? null; // CAS expectation for the next write
      if (t) file = sanitizePrefs(JSON.parse(t));
    } catch { /* no backup yet */ }
  }
  if (!store && !file) return;
  /** @type {Record<string, boolean>} */
  const next = {};
  for (const id of ALL_IDS) {
    const v = store?.[id] ?? file?.[id];
    next[id] = typeof v === "boolean" ? v : true;
  }
  if (JSON.stringify(next) === JSON.stringify(prefs)) return;
  prefs = next;
  try { cx.notify(); } catch { /* view gone */ }
}

// The sidebar shows only tracked providers; a paused one drops out of the chip.
function trackedProviders(status) {
  const list = status?.providers;
  if (!Array.isArray(list)) return [];
  return list.filter((p) => p && prefs[p.id] !== false);
}

function persist(st) {
  if (!dataFile) return;
  // Privacy contract (RECIPE "Watch out"): the disk cache holds numbers and
  // diagnostics — never an account identifier. accountText carries the signed-in
  // email, so it stays in the in-memory mirror and out of status.json; after a
  // restart the rows show their numbers immediately and the account text
  // repopulates with the first poll.
  const slim = {
    ts: st?.ts ?? 0,
    providers: (Array.isArray(st?.providers) ? st.providers : []).map((p) => {
      const copy = { ...p };
      delete copy.accountText;
      return copy;
    }),
  };
  const text = JSON.stringify(slim);
  Promise.resolve()
    .then(() => writeTextFile(dataFile, text, lastWritten))
    .then(() => { lastWritten = text; })
    .catch(() => {
      // File exists with other content (restart / CAS drift): resync from disk.
      readTextFile(dataFile)
        .then((cur) => { lastWritten = cur ?? null; })
        .catch(() => {});
    });
}

// Snapshot a view should render: its own copy unless another instance refreshed
// more recently — every refresh writes the module mirror before pinging
// setShared(), so a ping-triggered re-render picks up the newest numbers.
function freshStatus(view) {
  const m = lastStatus, v = view.s;
  if (!m) return v;
  if (!v) return m;
  return (m.ts ?? 0) >= (v.ts ?? 0) ? m : v;
}

// --- macmon-style visual helpers -------------------------------------------

const clampN = (min, max, v) => Math.max(min, Math.min(max, v));

// macmon-style severity tone: the row keeps the provider's base color until
// usage is severe — amber at >=75% used, red at >=90% used (the macmon
// template's pctTone thresholds).
function pctTone(t, pct, baseColor) {
  if (pct >= 90) return t.ansi1 ?? t.blocked ?? baseColor;
  if (pct >= 75) return t.ansi3 ?? t.done ?? baseColor;
  return baseColor;
}

function providerBase(t, id) {
  if (id === "claude") return t.ansi4 ?? t.accent ?? t.foreground; // blue
  if (id === "codex") return t.ansi5 ?? t.accent ?? t.foreground;   // violet
  return t.ansi2 ?? t.done ?? t.foreground;                          // green
}

// Small plan badge (Free / Pro / Plus / …) next to a provider name — the
// provider state carries whatever plan the provider reports (Claude
// subscriptionType, Codex plan_type); Antigravity's usage payload has none.
function planPill(t, plan) {
  const text = typeof plan === "string" ? plan.trim() : "";
  if (!text) return null;
  const shown = text.length > 12 ? `${text.slice(0, 12)}…` : text;
  return h_flex()
    .h(14)
    .px(4)
    .flex_none()
    .items_center()
    .rounded(3)
    .bg(t.raised)
    .text_size(9)
    .text_color(t.muted ?? t.dim)
    .tooltip(`Plan: ${text}`)
    .child(shown.charAt(0).toUpperCase() + shown.slice(1));
}

// The provider's live limit with the most used (sandglass "tightest");
// windows whose reset has passed are skipped.
function tightestWindow(p, now) {
  let best = null;
  for (const w of p?.windows ?? []) {
    if (!w || (w.resetAt && w.resetAt <= now)) continue;
    if (best === null || w.pct > best.pct) best = w;
  }
  return best;
}

// When a limit runs out if it keeps being used as fast as it has been since
// the window began: ms from now, or null when it lasts until its reset (or the
// window is too young / too little used to tell). Thresholds follow sandglass.
const RUN_OUT_MIN_ELAPSED = 0.1;
const RUN_OUT_MIN_USED = 5;
const RUN_OUT_MARGIN = 0.1;
function runsOutIn(w, now) {
  if (!w?.durationSec || !w.resetAt) return null;
  const untilReset = w.resetAt - now;
  const elapsedMs = w.durationSec * 1000 - untilReset;
  const used = w.pct;
  const left = 100 - used;
  if (untilReset <= 0 || left <= 0 ||
      elapsedMs < w.durationSec * 1000 * RUN_OUT_MIN_ELAPSED ||
      used < RUN_OUT_MIN_USED) return null;
  const inMs = (left / used) * elapsedMs;
  return inMs < untilReset - w.durationSec * 1000 * RUN_OUT_MARGIN ? inMs : null;
}

// Short countdown for run-out warnings: 42m, 3h 12m, 4d 2h.
function fmtDur(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds <= 0) return "0m";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

function runOutText(inMs) {
  return `about ${fmtDur(Math.max(60_000, inMs))} left at the current pace`;
}

async function claudeVersion() {
  if (UA_CACHE) return UA_CACHE;
  let v = "2.1.80";
  try {
    const r = await exec("claude", ["--version"], { timeout: 8000 });
    const m = /\d+\.\d+\.\d+/.exec(r?.stdout ?? "");
    if (m) v = m[0];
  } catch { /* keep default */ }
  UA_CACHE = `claude-code/${v}`;
  return UA_CACHE;
}

// --- generic helpers ----------------------------------------------------------

function num(x) { return typeof x === "number" && isFinite(x) ? x : null; }

// Masks anything token-shaped in text headed for persist()/the UI: a failed
// transport can echo request details, and error strings must never carry a
// credential (README privacy contract).
function redact(text) {
  const rules = [
    /\bBearer\s+\S+/gi,
    /\bsk-ant-[A-Za-z0-9_-]+/g,
    /\bsk-[A-Za-z0-9_-]{20,}/g,
    /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?/g,
  ];
  let s = String(text ?? "");
  for (const re of rules) s = s.replace(re, "[redacted]");
  return s;
}

// One GET per provider via the runtime `fetch`: custom headers ride in the
// options object, so an access token never appears in a command line / process
// table (the old curl argv did). res.status replaces scraping %{http_code};
// keep the custom UA/beta flags — providers rate-limit-bucket foreign ones.
const FETCH_TIMEOUT_MS = 20_000;
async function httpGet(url, hdrs, sleep = null) {
  const pending = fetch(url, { headers: hdrs }).then(async (res) => {
    let json = null;
    try { json = await res.json(); } catch { /* non-JSON body */ }
    return { code: res.status, json };
  });
  // The runtime fetch has no abort option, so a hung request is bounded by
  // racing it against the caller's task timer (cx.sleep threaded down from
  // refresh). A lost race just fails this provider's fetch — the orphaned
  // promise stays observed by Promise.race, like every other mod's network calls.
  if (!sleep) return pending;
  return Promise.race([
    pending,
    sleep(FETCH_TIMEOUT_MS).then(() => {
      throw new Error(`timeout after ${FETCH_TIMEOUT_MS}ms`);
    }),
  ]);
}

// Normalizes a "used percent + reset" window object from any of the providers.
// durationSec (the window's length) powers the sandglass-style early-run-out
// warning: Codex reports it per window, Claude and Antigravity get it from the
// known window kinds via the fallback argument.
function normWindow(w, fallbackDurationSec = null) {
  if (!w || typeof w !== "object") return null;
  const pct = num(w.utilization) ?? num(w.used_percentage) ?? num(w.percent);
  if (pct == null) return null;
  let resetAt = null;
  const r = w.resets_at ?? w.reset_at ?? w.resetsAt ?? null;
  if (typeof r === "number") resetAt = r > 1e12 ? r : r * 1000; // epoch s or ms
  else if (typeof r === "string") { const t = Date.parse(r); if (!isNaN(t)) resetAt = t; }
  const d = num(w.limit_window_seconds) ?? num(w.duration_sec) ?? num(w.durationSec) ?? fallbackDurationSec;
  return {
    pct: Math.max(0, Math.min(100, pct)),
    resetAt,
    durationSec: d != null && d > 0 ? d : null,
  };
}

// --- provider: Claude Code -----------------------------------------------------

function parseClaudeCreds(text) {
  if (!text) return null;
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  const o = j?.claudeAiOauth ?? (typeof j?.accessToken === "string" ? j : null);
  if (!o || typeof o.accessToken !== "string" || !o.accessToken) return null;
  // An API key is not an OAuth token: the usage endpoint rejects it.
  if (o.accessToken.startsWith("sk-ant-api")) return null;
  return {
    accessToken: o.accessToken,
    subscriptionType: typeof o.subscriptionType === "string" ? o.subscriptionType : null,
  };
}

async function claudeState(sleep = null) {
  const st = { id: "claude", label: "Claude Code", status: "none", accountText: "", source: null, err: null, windows: [], plan: null };
  // 1) plaintext credentials file (created on some platforms/logins)
  let oauth = null;
  let fileApikey = false;
  try {
    const raw = await readTextFile(`${home()}/.claude/.credentials.json`);
    const c = parseClaudeCreds(raw);
    if (c) { oauth = c; st.source = "~/.claude/.credentials.json"; }
    else if (typeof raw === "string" && raw.includes("sk-ant-api")) fileApikey = true;
  } catch { /* absent */ }
  // 2) macOS keychain items Claude Code may use
  if (!oauth) {
    for (const svc of ["Claude Code-credentials", "Claude Code"]) {
      try {
        const r = await exec("security", ["find-generic-password", "-s", svc, "-w"], { timeout: 8000 });
        const v = (r?.stdout ?? "").trim();
        if (!v) continue;
        const c = parseClaudeCreds(v);
        if (c) { oauth = c; st.source = `keychain:${svc}`; break; }
        if (st.status === "none" && v.startsWith("sk-ant-api")) {
          st.status = "apikey"; st.source = `keychain:${svc}`;
        }
      } catch { /* item missing or locked */ }
    }
  }
  // An API-key install on a platform without the keychain (Linux/Windows):
  // the credentials file alone carries the sk-ant-api token. Classify it the
  // same way as the keychain path above — signed in with a key, not signed out.
  if (!oauth && fileApikey && st.status !== "apikey") {
    st.status = "apikey";
    st.source = st.source ?? "~/.claude/.credentials.json";
  }
  // account email is plain metadata in ~/.claude.json (display only)
  let email = null;
  try {
    const j = JSON.parse(await readTextFile(`${home()}/.claude.json`));
    email = j?.oauthAccount?.emailAddress ?? null;
  } catch { /* fine without */ }

  if (!oauth) return st; // none/apikey modes carry no subscription numbers to fetch
  st.plan = oauth.subscriptionType || null; // e.g. "pro" / "max" — shown as a pill
  try {
    const ua = await claudeVersion();
    const { code, json } = await httpGet(`https://${CLAUDE_HOST}${CLAUDE_USAGE_PATH}`, {
      Authorization: `Bearer ${oauth.accessToken}`,
      "anthropic-beta": OAUTH_BETA,
      "User-Agent": ua,
    }, sleep);
    if (code === 200 && json) {
      const five = normWindow(json.five_hour ?? json.session, 18000);      // 5h
      const week = normWindow(json.seven_day ?? json.weekly, 604800);      // 7d
      if (five) st.windows.push({ short: "5h", label: "Current session (5-hour window)", ...five });
      if (week) st.windows.push({ short: "weekly", label: "Current week", ...week });
      for (const m of Array.isArray(json.limits) ? json.limits : []) {
        const w = normWindow(m, 604800); // model-scoped limits are weekly
        if (!w) continue;
        const name = m?.display_name ?? m?.modelDisplayName ?? m?.model ?? null;
        st.windows.push({ short: "wk", label: `Weekly${typeof name === "string" && name ? ` · ${name}` : ""}`, ...w });
      }
      st.status = "ok";
      st.accountText = `claude.ai subscription${oauth.subscriptionType ? ` · ${oauth.subscriptionType}` : ""}${email ? ` · ${email}` : ""}`;
    } else if (code === 429) {
      st.status = "error"; st.err = "Anthropic rate-limited this lookup — retrying next poll.";
    } else if (code === 401 || code === 403) {
      st.status = "error"; st.err = "Token rejected (expired?). Claude Code refreshes it on next use; this retries automatically.";
    } else {
      const t = json?.error?.type ? ` · ${json.error.type}` : "";
      st.status = "error"; st.err = `HTTP ${Number.isFinite(code) ? code : "?"}${t}`;
    }
  } catch (e) {
    st.status = "error"; st.err = redact(String(e?.message ?? e)).slice(0, 120);
  }
  if (st.source && email && !st.accountText) st.accountText += ` · ${email}`;
  return st;
}

// --- provider: OpenAI Codex ----------------------------------------------------

function parseCodexCreds(text) {
  if (!text) return null;
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  const t = j?.tokens ?? (typeof j?.access_token === "string" ? j : null);
  if (!t || typeof t.access_token !== "string" || !t.access_token) return null;
  // A plain OpenAI API key cannot read ChatGPT-plan quotas.
  // ChatGPT OAuth access tokens are JWTs (three dot-separated parts); a bare
  // API key cannot read plan quotas- treat non-JWT values as no creds.
  const tok = t.access_token;
  if (!(typeof tok === "string" && tok.startsWith("eyJ") && tok.split(".").length === 3)) return null;
  const acct = typeof t.account_id === "string" && t.account_id ? t.account_id : null;
  return { accessToken: t.access_token, accountId: acct };
}

async function codexState(sleep = null) {
  const st = { id: "codex", label: "Codex", status: "none", accountText: "", source: null, err: null, windows: [], plan: null };
  let cauth = null;
  try {
    const c = parseCodexCreds(await readTextFile(`${home()}/.codex/auth.json`));
    if (c) { cauth = c; st.source = "~/.codex/auth.json"; }
  } catch { /* absent */ }
  if (!cauth) {
    try {
      const r = await exec("security", ["find-generic-password", "-s", "Codex Auth", "-w"], { timeout: 8000 });
      const v = (r?.stdout ?? "").trim();
      if (v) {
        const c = parseCodexCreds(v);
        if (c) { cauth = c; st.source = "keychain:Codex Auth"; }
        else if (v.startsWith("sk") && v.length > 12) { st.status = "apikey"; st.source = "keychain:Codex Auth"; }
      }
    } catch { /* item missing or locked */ }
  }
  if (!cauth) return st; // none / apikey: no plan numbers to show
  try {
    const hdrs = { Authorization: `Bearer ${cauth.accessToken}` };
    if (cauth.accountId) hdrs["ChatGPT-Account-Id"] = cauth.accountId;
    const { code, json } = await httpGet(`https://${CODEX_HOST}${CODEX_USAGE_PATH}`, hdrs, sleep);
    const rl = json?.rate_limit;
    if (code === 200 && rl) {
      const add = (w, label, short) => {
        const n = normWindow(w);
        if (n) st.windows.push({ short, label, ...n });
      };
      // Window labels come from the limit length when present (the endpoint's
      // primary/secondary order has been observed both ways).
      const winLabel = (w, fallbackShort) => {
        const sec = num(w?.limit_window_seconds);
        if (sec != null && sec <= 21600) return ["5h", "Session window"];
        if (sec != null && sec >= 172800) return ["weekly", "Weekly window"];
        if (sec != null) return [`${Math.round(sec / 3600)}h`, `Window (${Math.round(sec / 3600)}h)`];
        return [fallbackShort, fallbackShort === "5h" ? "Session window" : "Weekly window"];
      };
      for (const key of ["primary_window", "secondary_window"]) {
        const w = rl[key];
        if (!w) continue;
        const [short, label] = winLabel(w, key === "primary_window" ? "5h" : "weekly");
        add(w, label, short);
      }
      // Per-model / code-review extras: shape varies between CLI versions —
      // render whatever parses as a plain window and skip the rest.
      for (const m of Array.isArray(rl.additional_rate_limits) ? rl.additional_rate_limits : []) {
        const w = normWindow(m);
        if (!w) continue;
        const name = m?.model_name ?? m?.display_name ?? m?.rate_limit_type ?? null;
        st.windows.push({ short: "extra", label: `Additional${typeof name === "string" && name ? ` · ${name}` : ""}`, ...w });
      }
      const cr = normWindow(rl.code_review_rate_limit);
      if (cr) st.windows.push({ short: "cr", label: "Code review", ...cr });
      if (st.windows.length) {
        st.status = "ok";
        st.plan = typeof rl.plan_type === "string" ? rl.plan_type : null;
        st.accountText = `ChatGPT plan quota${rl.plan_type ? ` · ${rl.plan_type}` : ""}${typeof rl.email === "string" && rl.email ? ` · ${rl.email}` : ""}`;
      } else {
        st.status = "error";
        st.err = "No readable limit windows in the usage response.";
      }
    } else if (code === 401 || code === 403) {
      st.status = "error";
      st.err = "Access token expired — open Codex once (it refreshes on use) or run codex login, then reopen this panel.";
    } else if (code === 429) {
      st.status = "error"; st.err = "OpenAI rate-limited this lookup — retrying next poll.";
    } else {
      st.status = "error"; st.err = `HTTP ${Number.isFinite(code) ? code : "?"}`;
    }
  } catch (e) {
    st.status = "error"; st.err = redact(String(e?.message ?? e)).slice(0, 120);
  }
  return st;
}

// --- provider: Google Antigravity ----------------------------------------------

async function agyState() {
  // The usage payload carries no plan/tier field, so plan stays null here.
  const st = { id: "antigravity", label: "Antigravity", status: "none", accountText: "", source: null, err: null, windows: [], plan: null };
  // Prefer the absolute install path: the app process may not have ~/.local/bin in PATH.
  const candidates = [`${home()}/.local/bin/agy`, "agy"];
  let r = null, launched = false, launchErr = null;
  for (const bin of candidates) {
    try { r = await exec(bin, ["usage", "--json"], { timeout: 40000 }); launched = true; break; }
    catch (e) {
      const m = String(e?.message ?? e);
      if (/not found|ENOENT|no such file/i.test(m)) continue; // missing at this path; try the next candidate
      launchErr = redact(m); break; // binary exists but failed for real: report that, not "not installed"
    }
  }
  if (!launched && !r) {
    st.status = "unavailable";
    st.err = launchErr ?? "agy CLI not installed — install Antigravity CLI to see quotas here.";
    return st;
  }
  let j = null;
  try { j = JSON.parse((r?.stdout ?? "").trim()); } catch { /* fall through */ }
  const text = `${r?.stdout ?? ""} ${r?.stderr ?? ""}`.trim();
  if (!j || j.status !== "SUCCESS") {
    st.status = "none";
    st.err = /sign[- ]?in|log ?in|auth/i.test(text)
      ? "Not signed in — run `agy login` with your Google account."
      : redact(text.split("\n")[0] || "agy usage returned no data.").slice(0, 140);
    return st;
  }
  const groups = j?.command?.data?.groups;
  if (!Array.isArray(groups)) { st.status = "none"; st.err = "Unexpected agy usage payload."; return st; }
  for (const g of groups) {
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const rem = num(b?.remaining_fraction);
      if (rem == null) continue;
      const pct = Math.max(0, Math.min(100, (1 - rem) * 100)); // API reports remaining
      let resetAt = null;
      if (typeof b?.reset_time === "string") { const t = Date.parse(b.reset_time); if (!isNaN(t)) resetAt = t; }
      const win = typeof b?.window === "string" ? b.window : "";
      const short = /week/i.test(win) || /week/i.test(b?.name ?? "") ? "weekly"
        : /5|hour|session/i.test(win) || /five/i.test(b?.name ?? "") ? "5h" : "quota";
      const durationSec = short === "weekly" ? 604800 : short === "5h" ? 18000 : null;
      st.windows.push({ short, label: b?.name ?? g?.name ?? "Quota", pct, resetAt, durationSec });
    }
  }
  if (!st.windows.length) { st.status = "none"; st.err = "No quota buckets in the response."; return st; }
  st.status = "ok";
  st.source = "agy usage --json";
  st.accountText = `Antigravity plan quota (Google account)`;
  return st;
}

// --- formatting helpers --------------------------------------------------------

function fmtPct(p) { return p == null ? "—" : `${Math.round(p)}%`; }

function fmtReset(resetAt) {
  if (!resetAt) return "";
  const d = new Date(resetAt);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const diff = resetAt - Date.now();
  if (diff <= 0) return `resets ${hhmm} · any moment`;
  // Round the whole span first: rounding hours and minutes separately could
  // print "in 60m" (3599 s → h=0, m=60) instead of "in 1h 0m".
  const totalMin = Math.round(diff / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `resets ${hhmm} · in ${h > 0 ? `${h}h ` : ""}${m}m`;
}

const DAY_MS = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// When a used-up limit is back, short enough to sit where its bar was (sandglass):
// "22:40" today, "Fri 09:05" within a week, else "Dec 11".
function backAt(at, now = Date.now()) {
  if (!at) return "";
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const dayStart = (x) => { const q = new Date(x); return new Date(q.getFullYear(), q.getMonth(), q.getDate()).getTime(); };
  const days = Math.round((dayStart(at) - dayStart(now)) / DAY_MS);
  if (days <= 0) return time;
  if (days < 7) return `${WEEKDAYS[d.getDay()]} ${time}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

function agoLabel(ts) {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

// Absolute local clock stamp ("16:32:05") — when the numbers were last checked.
function clockLabel(ts) {
  if (!ts) return "never";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// One compact line per provider for the chip tooltip, including the refill time
// of empty limits and any early-run-out warning.
function statusLine(p) {
  if (!p) return "";
  const name = p.stale
    ? `${p.label} (stale${p.staleNote ? `: ${p.staleNote}` : ""})`
    : p.label;
  // `?.` — the snapshot can come from a hand-edited or half-written status.json
  // whose provider entries lack `windows`; the disk load validates the array
  // shape but not every entry.
  if (p.status === "ok" && p.windows?.length) {
    const now = Date.now();
    const ws = p.windows.map((w) => {
      const rem = w.pct == null ? null : clampN(0, 100, 100 - w.pct);
      let line = `${w.short} ${fmtPct(rem)}`;
      if (rem != null && rem <= 0 && w.resetAt && w.resetAt > now) line += ` (refills ${backAt(w.resetAt, now)})`;
      else if (w.resetAt) line += ` (${fmtReset(w.resetAt).replace("resets ", "")})`;
      const out = runsOutIn(w, now);
      if (out !== null) line += ` — ${runOutText(out).toLowerCase()}`;
      return line;
    }).join(" · ");
    return `${name}: ${ws}`;
  }
  if (p.err) return `${name}: ${p.err}`;
  const hints = {
    apikey: "API-key mode — no subscription limits",
    none: "Not signed in",
    unavailable: "CLI not installed",
  };
  return `${name}: ${hints[p.status] ?? p.status}`;
}

// --- provider registry -----------------------------------------------------

// One entry per provider: the render label, the state probe, and the id the
// prefs switch file is keyed by. A provider whose id is `false` in `prefs` is
// not probed by refresh() and drops out of the sidebar chip; its section still
// renders (paused) so the switch stays reachable.
const PROVIDERS = [
  { id: "claude", label: LABELS.claude, run: claudeState },
  { id: "codex", label: LABELS.codex, run: codexState },
  { id: "antigravity", label: LABELS.antigravity, run: agyState },
];

// --- the mod -------------------------------------------------------------------

export default class AiLimits extends View {
  init(_props, cx) {
    this.p = props() ?? {};
    this.isOverlay = Boolean(this.p.overlay);
    this.s = lastStatus; // instant render from the module mirror
    this.barsW = 0;      // measured width for progress-bar fills
    if (checking()) return;

    // Restore the per-provider switches before anything renders from disk; the
    // first probe (poller tick / dialog refresh) waits for it via waitForPrefs.
    cx.spawn(async (pcx) => {
      try { await hydratePrefs(pcx); } finally { prefsReady = true; }
    });

    // Disk backup survives restarts/hot reloads when the mirror is empty.
    if (!this.s && dataFile) {
      cx.spawn(async (scx) => {
        try {
          const t = await readTextFile(dataFile);
          if (t) {
            const j = JSON.parse(t);
            if (j && Array.isArray(j.providers)) {
              lastStatus = j; this.s = j;
              // CAS seed: the first persist after a restart must not collide
              // with the very file we just loaded (expected=null would reject).
              lastWritten = t;
              scx.notify();
            }
          }
        } catch { /* no backup yet */ }
      });
    }

    if (this.isOverlay) {
      this.handle = cx.focus_handle();
      // Opening must not double-fetch right after the chip polled: re-check on
      // open only when there is no snapshot or it is older than one poll interval
      // (window was hidden for a while, or sign-in guidance says "reopen panel").
      const age = Date.now() - (lastStatus?.ts ?? 0);
      if (!lastStatus || age > POLL_MS) {
        cx.spawn(async (acx) => {
          await waitForPrefs(acx);
          await this.refresh(null, (ms) => acx.sleep(ms));
          try { acx.notify(); } catch {}
        });
      }
    } else {
      this.startPoller(cx);
    }
  }

  close() { this.pollerClosed = true; }

  startPoller(cx) {
    cx.spawn(async (cx) => {
      await waitForPrefs(cx);
      for (;;) {
        if (this.pollerClosed) break;
        try {
          // Poll gently while the window is hidden; still refresh when shown.
          const w = window();
          if (!w || w.visible !== false) {
            await this.refresh(null, (ms) => cx.sleep(ms));
            // Isolate notify(): a stale-context throw here must not kill the
            // only poller — init does not re-run for an already-mounted view
            // after a hot reload, so a break here meant polling stopped for
            // good (observed: status.json frozen 12h after one refresh).
            try { cx.notify(); } catch { /* view replaced; keep polling */ }
          }
        } catch {
          // A transient failure must not kill the poller either; fall through
          // to the inter-tick sleep and try again next tick.
        }
        if (this.pollerClosed) break;
        try {
          await cx.sleep(POLL_MS);
        } catch {
          // cx is stale (view reloaded): fall back to a process sleep so the
          // loop survives instead of dying on the timer.
          try { await exec("sleep", [String(Math.ceil(POLL_MS / 1000))]); }
          catch { break; } // no timer at all: stop rather than spin
        }
      }
    });
  }

  async refresh(only = null, sleep = null) {
    // Serialize overlapping refreshes (poll tick + ↻ click + dialog open): each
    // merges against this.s and persists, and without a queue the slower one
    // lands its stale merge last, overwriting fresher numbers and flipping the
    // pending spinner around. Chained, not raced — a failed refresh does not
    // wedge the queue.
    const tail = this.refreshTail ?? Promise.resolve();
    const next = tail.then(
      () => this.refreshNow(only, sleep),
      () => this.refreshNow(only, sleep),
    );
    this.refreshTail = next.catch(() => { });
    return next;
  }

  async refreshNow(only = null, sleep = null) {
    // Only tracked providers are looked up: a provider switched off is not
    // probed at all (no API call, no `agy` run, no keychain prompt) and its
    // previous numbers are dropped from the snapshot. Entries for providers
    // with an in-flight refresh are kept unchanged so a single-provider toggle
    // cannot blank the other rows.
    const on = ALL_IDS.filter((id) => prefs[id] !== false);
    const ids = (only ?? on).filter((id) => on.includes(id));
    const results = new Map();
    let inflight = ids.slice();
    setPending(inflight);
    await Promise.all(ids.map(async (id) => {
      const def = PROVIDERS.find((p) => p.id === id);
      try {
        results.set(id, await def.run(sleep));
      } catch (e) {
        results.set(id, {
          id, label: def.label, status: "error", accountText: "", source: null,
          err: redact(String(e?.message ?? e)).slice(0, 120), windows: [], plan: null,
        });
      }
      inflight = inflight.filter((x) => x !== id);
      setPending(inflight);
    }));

    // Merge: a poll that came back with no numbers for a provider keeps its
    // last known reading (while it is younger than KEEP_MISSING_MS) and marks
    // it stale, so a transient failure never blanks a row that had fresh
    // numbers. Entries for providers still in flight are kept unchanged.
    const now = Date.now();
    const prevTs = this.s?.ts ?? now;
    const prev = new Map((this.s?.providers ?? []).map((p) => [p.id, p]));
    const providers = [];
    for (const def of PROVIDERS) {
      if (prefs[def.id] === false) continue;
      const fresh = results.get(def.id);
      const old = prev.get(def.id);
      if (!fresh) { if (old) providers.push({ ...old }); continue; }
      if ((fresh.windows ?? []).length) providers.push({ ...fresh, updatedAt: now });
      else if (old?.windows?.length && now - (old.updatedAt ?? prevTs) < KEEP_MISSING_MS) {
        providers.push({ ...old, stale: true, staleNote: fresh.err ?? "Not read this time" });
      } else providers.push(fresh);
    }
    const next = { ts: now, providers };
    this.s = next;
    lastStatus = next;
    persist(next);
    // Cross-view broadcast (same trick as the prefs toggle): setShared re-renders
    // every mounted copy and each render reads through freshStatus(), so a
    // dialog-side "Refresh now" moves the sidebar chip's clock in the same frame
    // instead of waiting for its next poll tick. Payload stays tiny on purpose.
    try { setShared(STATUS_PING, next.ts); } catch { /* store unavailable */ }
  }

  startRefresh(cx, ids = null) {
    // The click's sync cx only lives for this frame; the task owns its own.
    cx.spawn(async (acx) => { await this.refresh(ids, (ms) => acx.sleep(ms)); try { acx.notify(); } catch {} });
  }

  openDetail() {
    openOverlay({ mod: "ai-limits", kind: "dialog", width: 500, height: 540 });
  }

  // ------------------------------------------------------------------- chip

  actionButton(t, id, label, tip, onClick) {
    return h_flex()
      .id(id)
      .h(20)
      .px(6)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(5)
      .text_size(11)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .cursor_pointer()
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { try { cx?.stop_propagation?.(); } catch {} onClick(_e, cx); })
      .child(label);
  }

  // Sidebar row per provider: full name + small plan pill, REMAINING percent
  // in the macmon severity tone (provider base color, amber/red when heavily
  // used), and a thin right-anchored gauge below that shrinks toward the right
  // edge as the window is consumed; an amber dot means the tightest limit runs
  // out before its reset at the current pace.
  spinner(t) {
    return svg(SPINNER_ICON)
      .size(10)
      .flex_none()
      .spin(900)
      .text_color(t.dim)
      .tooltip("Refreshing");
  }

  chipMetricRow(t, p, stale, pending) {
    const now = Date.now();
    const w = tightestWindow(p, now) ?? (p.windows ?? [])[0] ?? null;
    const pct = w?.pct ?? null;
    const rem = pct == null ? null : clampN(0, 100, 100 - pct);
    const color = pct == null ? (t.muted ?? t.dim) : pctTone(t, pct, providerBase(t, p.id));
    const trackPx = clampN(100, 420, Math.round(this.measuredWidth ?? 244) - 24);
    const passed = Boolean(w?.resetAt) && w.resetAt <= now;
    // Right-anchored remaining gauge: the filled bar shrinks toward the right
    // edge as the window is consumed.
    const fillPx = passed || rem == null || rem <= 0 ? 0 : clampN(2, trackPx, Math.round((trackPx * rem) / 100));
    const out = passed ? null : runsOutIn(w, now);
    const pill = planPill(t, p.plan);
    return v_flex()
      .id(`ail-metric-${p.id}`)
      .gap(3)
      .tooltip(statusLine(p))
      .when(Boolean(stale), (el) => el.opacity(0.82))
      .child(h_flex().items_center().justify_between().gap(6)
        .child(h_flex().min_w(0).gap(4).items_center()
          .child(div().min_w(0).text_size(11.5).font_medium().text_color(t.muted ?? t.dim).truncate().child(p.label ?? p.id))
          .when(Boolean(pill), (el) => el.child(pill)))
        .child(h_flex().gap(4).items_center()
          .when(pending, (el) => el.child(this.spinner(t)))
          .when(!pending && out !== null, (el) => el
            .child(div().size(5).flex_none().rounded(3).bg(t.ansi3 ?? "#d9a441")))
          .child(div().text_size(11.5).font_medium().text_color(color)
            .child(passed ? "reset" : fmtPct(rem)))))
      .child(h_flex().w(trackPx).h(4).rounded(2).bg(t.hover).overflow_hidden().justify_end()
        .when(fillPx > 0, (el) => el.child(div().w(fillPx).h(4).rounded(2).bg(color))));
  }

  renderChip(t) {
    const s = freshStatus(this);
    // Paused providers disappear from the chip entirely — that is a property
    // of their switch, not of whether a snapshot happened to contain them.
    const providers = trackedProviders(s);
    const trackedIds = ALL_IDS.filter((id) => prefs[id] !== false);
    let titleTip = `AI usage limits · ${ALL_IDS.map((id) => LABELS[id]).join(" / ")} · polls every 5m`;
    if (trackedIds.length < ALL_IDS.length) {
      titleTip = trackedIds.length
        ? `AI usage limits · showing ${trackedIds.map((id) => LABELS[id]).join(" / ")} · polls every 5m`
        : "AI usage limits · every provider is paused · polls every 5m";
    }

    const header = h_flex()
      .h(30)
      .flex_none()
      .px(8)
      .mx(8)
      .mt(2)
      .items_center()
      .justify_between()
      .text_size(11.5)
      .font_medium()
      .text_color(t.dim)
      .child(h_flex().id("ai-limits-title").items_center()
        .tooltip(titleTip)
        .child("AI limits"))
      .child(h_flex().gap(2).items_center()
        .child(this.actionButton(t, "ail-refresh-chip", "⟳", "Refresh now", (_e, cx) => this.startRefresh(cx)))
        .child(this.actionButton(t, "ail-popout", "↗", "Open AI limits detail", () => this.openDetail())));

    // Footer carries WHEN the numbers were last fetched (absolute local clock);
    // hovering adds the relative age, and a snapshot older than STALE_AFTER
    // gets a "stale" mark. Reset countdowns live in the detail dialog.
    const snapStale = s ? Date.now() - s.ts > STALE_AFTER : false;
    let footer = null;
    if (s) {
      footer = h_flex().pt(2).items_center().text_size(11)
        .child(div().text_color(t.dim).truncate()
          .tooltip(agoLabel(s.ts))
          .child(`last check ${clockLabel(s.ts)}${snapStale ? " · stale" : ""}`));
    }

    let bodyContent;
    if (!s) {
      bodyContent = [div().py(6).text_size(11.5).text_color(t.dim)
        .child("Looking up Claude / Codex / Antigravity…")];
    } else if (!providers.length) {
      bodyContent = [div().py(6).text_size(11.5).text_color(t.dim)
        .child("Every provider is paused — open ↗ to choose which quotas to track.")];
    } else {
      const pend = pendingSet();
      bodyContent = [
        ...providers.map((p) => this.chipMetricRow(t, p, snapStale || p.stale === true, pend.has(p.id))),
        ...(footer ? [footer] : []),
      ];
    }

    return v_flex()
      .id("ai-limits-root")
      .size_full()
      .min_h(0)
      // Panel body is deliberately NOT clickable — only the two header
      // buttons (⟳ refresh / ↗ detail) carry click actions.
      .on_size_change((size, cx) => {
        const zoom = settings().zoom || 1;
        const w = Math.round(size.width / zoom);
        if (w > 0 && Math.abs(w - (this.measuredWidth ?? 0)) >= 2) { this.measuredWidth = w; cx.notify(); }
      })
      .child(header)
      .child(v_flex().id("ai-limits-body").flex_1().min_h(0).px(12).pb(8).gap(7).overflow_y_scrollbar().mode("hover")
        .children(bodyContent));
  }

  // ---------------------------------------------------------------- detail

  // Detail-dialog window row: the name (with an amber dot — the same warning
  // marker the chip uses — when the limit runs out before its reset at this
  // pace), remaining % in the macmon severity tone, and the bar — or a
  // "refills 22:40" line while the limit is empty, or a dim "reset" once its
  // reset has passed.
  barRow(t, idSeed, label, w, baseId) {
    const now = Date.now();
    const pct = w?.pct ?? null;
    const rem = pct == null ? null : clampN(0, 100, 100 - pct);
    const color = pct == null ? t.dim : pctTone(t, pct, providerBase(t, baseId));
    const mw = this.measuredWidth ?? 0;
    const trackPx = this.barsW > 0 ? this.barsW
      : (mw >= 124 ? Math.min(420, Math.max(100, Math.round(mw - 24))) : 0);
    // Right-anchored remaining gauge, like the chip: the bar shrinks toward
    // the right edge as the window is consumed.
    const fillW = trackPx > 0 && rem != null && rem > 0 ? Math.max(2, Math.round((trackPx * rem) / 100)) : 0;
    const passed = Boolean(w?.resetAt) && w.resetAt <= now;
    const empty = !passed && rem != null && rem <= 0 && Boolean(w?.resetAt);
    const out = passed ? null : runsOutIn(w, now);
    const warn = t.ansi3 ?? "#d9a441";
    return v_flex()
      .gap(4)
      .py(7)
      .child(h_flex().items_center().justify_between().gap(8)
        .child(h_flex().min_w(0).gap(5).items_center()
          .when(out !== null, (el) => el
            .child(div().size(5).flex_none().rounded(3).bg(warn)))
          .child(div().min_w(0).text_size(12).font_medium().truncate()
            .tooltip(out !== null ? `${label}\n${runOutText(out)}` : label)
            .child(label)))
        .child(div().text_size(12).font_semibold().text_color(passed ? t.dim : color)
          .child(passed ? "reset" : fmtPct(rem))))
      .when(empty, (el) => el.child(div().h(7).flex().items_center()
        .text_size(11).text_color(t.ansi1 ?? t.blocked ?? "#e5534b")
        .child(`refills ${backAt(w.resetAt, now)}`)))
      .when(!empty, (el) => el.child(
        h_flex().id(idSeed)
          .on_size_change((sz, cx) => { const wpx = Math.round(sz.width / (settings().zoom || 1)); if (Math.abs(wpx - this.barsW) >= 2) { this.barsW = wpx; cx.notify(); } })
          .h(7).rounded(4).bg(t.raised).justify_end().overflow_hidden()
          .when(!passed, (el2) => el2
            .child(div().h(7).rounded(4).w(fillW).bg(color)))))
      .when(Boolean(w?.resetAt) && !passed, (el) => el.child(
        div().text_size(10.5).text_color(t.dim).child(fmtReset(w.resetAt)),
      ));
  }

  providerSection(t, idx, entry, def, pending) {
    const paused = prefs[def.id] === false;
    const p = entry ?? { id: def.id, label: def.label, status: "pending", windows: [], err: null };
    let statusText = "", statusColor = t.dim;
    if (paused) {
      statusText = "Paused — quota lookups are off for this provider";
    } else if (p.status === "pending") {
      statusText = "Waiting for the first lookup…";
    } else if (p.status === "ok") {
      statusText = p.accountText || "Signed in";
      statusColor = t.done;
    } else if (p.status === "apikey") {
      statusText = "API-key mode — no subscription limits";
      statusColor = t.working ?? t.dim;
    } else if (p.status === "unavailable") {
      statusText = p.err || "CLI not installed";
    } else if (p.err) {
      statusText = p.err;
      statusColor = t.blocked;
    } else {
      statusText = "Not signed in";
    }

    const hints = {
      claude: {
        apikey: "Claude Code is authenticated with an API key: usage is pay-per-token and there are no 5-hour/weekly subscription limits to show.\n\nTo see subscription limits, sign in with your claude.ai account (claude auth login in a terminal), then reopen this panel.",
        none: "No Claude Code sign-in found on this machine.\n\nRun `claude auth login` in a terminal to connect your claude.ai subscription, then reopen this panel.",
      },
      codex: {
        apikey: "Codex is configured with an OpenAI API key: usage is pay-per-token; ChatGPT-plan quota windows don't apply.",
        none: "No Codex sign-in found (~/.codex/auth.json or the \"Codex Auth\" keychain item).\n\nInstall the Codex CLI and run `codex login`, then reopen this panel. This mod reads credentials read-only — it never refreshes or writes them.",
      },
      antigravity: {
        none: "No Antigravity quota data.\n\nRun `agy login` with your Google account, then reopen this panel. (Quotas can't be read when signed in with a Gemini API key — check aistudio.google.com/usage instead.)",
      },
    };

    const body = [];
    if (paused) {
      body.push(div().py(4).text_size(11).text_color(t.dim)
        .child("Quota numbers disappear while paused; switching it back on refetches this provider right away."));
    } else if ((p.windows ?? []).length) {
      p.windows.forEach((w, wi) => body.push(this.barRow(t, `ail-bar-${idx}-${wi}`, w.label, w, def.id)));
    } else if (hints[p.id]?.[p.status] || (p.err && p.status !== "unavailable")) {
      const text = hints[p.id]?.[p.status] ?? p.err;
      body.push(div().py(4).text_size(11).text_color(t.dim).child(text));
    } else if (!p.err) {
      body.push(div().py(4).text_size(11).text_color(t.dim).child("Waiting for the first lookup…"));
    }

    const pill = planPill(t, entry?.plan);
    return v_flex()
      .id(`ail-section-${idx}`)
      .gap(2)
      .pb(10)
      .child(h_flex().items_center().justify_between().gap(10)
        .child(h_flex().min_w(0).gap(6).items_center()
          .child(div().min_w(0).text_size(13).font_semibold().truncate().child(def.label))
          .when(Boolean(pill), (el) => el.child(pill))
          .when(Boolean(pending), (el) => el.child(this.spinner(t))))
        .child(this.togglePill(t, def.id, !paused, (_e, cx) => this.toggleProvider(def.id, cx))))
      .when(Boolean(statusText), (el) => el.child(div().text_size(10.5).text_color(statusColor).truncate().child(statusText)))
      .when(Boolean(p.stale), (el) => el.child(div().min_w(0).truncate().text_size(10.5).text_color(t.ansi3 ?? "#d9a441")
        .child(`Last known values${p.staleNote ? ` — ${p.staleNote}` : ""}`)))
      .children(body);
  }

  togglePill(t, id, on, action) {
    const label = LABELS[id] ?? id;
    return h_flex()
      .id(`ail-toggle-${id}`)
      .px(9)
      .h(22)
      .items_center()
      .rounded(6)
      .border_1()
      .border_color(on ? t.done : t.input)
      .bg(on ? t.done : t.raised)
      .text_color(on ? (t.solid_foreground ?? t.background ?? t.foreground) : t.dim)
      .text_size(10)
      .font_medium()
      .cursor_pointer()
      .hover((s2) => s2.opacity(0.9))
      .tooltip(on ? `${label}: checking remaining quota (click to pause)` : `${label}: paused — click to resume checks`)
      .on_click(action)
      .child(on ? "On" : "Off");
  }

  toggleProvider(id, cx) {
    if (!ALL_IDS.includes(id)) return;
    const wasOn = prefs[id] !== false;
    setProvider(id, !wasOn);
    // setShared re-renders every copy of this mod (sidebar chip included), so
    // an OFF switch drops the row immediately; notify() covers this view.
    try { cx?.notify?.(); } catch { /* view gone */ }
    // Turning one back on wants fresh numbers, not a blank row.
    if (!wasOn && cx) this.startRefresh(cx, [id]);
  }

  renderDetail(t) {
    const p = props() ?? {};
    const s = freshStatus(this);
    const self = this;

    return v_flex()
      .id("ai-limits-detail")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          if (p.overlay) closeOverlay(p.overlay);
          cx.stop_propagation();
        }
      })
      .size_full()
      .min_h(0)
      .p(16)
      .bg(t.popover)
      .text_color(t.foreground)
      // header
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(14.5).font_semibold().child("AI usage limits"))
        .child(this.button(t, "ail-close", "Close", false, () => { if (p.overlay) closeOverlay(p.overlay); }, true)))
      // sections
      .child(div().pt(6).flex_1().min_h(0).overflow_y_scrollbar()
        .when(!s, (el) => el.child(
          div().py(4).text_size(11.5).text_color(t.dim).child("Looking up Claude / Codex / Antigravity auth…"),
        ))
        .when(Boolean(s), (el) => {
          const pend = pendingSet();
          return el.children(PROVIDERS.map((def, i) => {
            const entry = (s.providers ?? []).find((p) => p.id === def.id) ?? null;
            return this.providerSection(t, i, entry, def, pend.has(def.id));
          }));
        })
      )
      // footer
      .child(h_flex().items_center().pt(10)
        .child(div().flex_1().text_size(10).text_color(t.dim).truncate()
          .tooltip(s ? agoLabel(s.ts) : "")
          .child(s ? `last check ${clockLabel(s.ts)}` : ""))
        .child(this.button(t, "ail-refresh", "Refresh now", true, (_e, cx) => self.startRefresh(cx), false)));
  }

  button(t, id, text, primary, action, small = false) {
    return h_flex()
      .id(id)
      .h(small ? 24 : 30)
      .px(small ? 9 : 13)
      .items_center()
      .rounded(8)
      .border_1()
      .border_color(primary ? t.solid : t.input)
      .bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(small ? 11 : 12.5)
      .font_medium()
      .cursor_pointer()
      .hover((st) => st.opacity(0.88))
      .on_click(action)
      .child(text);
  }

  render() {
    const t = theme();
    if (this.isOverlay) return this.renderDetail(t);
    return this.renderChip(t);
  }
}