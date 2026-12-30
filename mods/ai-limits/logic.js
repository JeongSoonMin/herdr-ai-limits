// Pure logic for the ai-limits mod: credential parsing, usage-window
// normalization, run-out math and display formatting. No herdr / gpui-kit
// imports, so everything is unit-testable under plain Node (node --test tests/).

export const ALL_IDS = ["claude", "codex", "antigravity"];
export const LABELS = { claude: "Claude Code", codex: "Codex", antigravity: "Antigravity" };

export const sanitizePrefs = (v) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  /** @type {Record<string, boolean>} */
  const out = {};
  let known = 0;
  for (const id of ALL_IDS) {
    if (typeof v[id] === "boolean") { out[id] = v[id]; known += 1; }
  }
  return known ? out : null;
};

export function prefsBlob(prefsObj) {
  return {
    claude: prefsObj.claude !== false,
    codex: prefsObj.codex !== false,
    antigravity: prefsObj.antigravity !== false,
  };
}

export function trackedProviders(status, prefsObj) {
  const list = status?.providers;
  if (!Array.isArray(list)) return [];
  return list.filter((p) => p && prefsObj?.[p.id] !== false);
}

// Provider ids still mid-refresh, for the spinner. `payload` is the
// shared-store [ts, ids] broadcast and `mirror` the local { ts, ids } copy
// kept when the store is unavailable. A source only counts while it is fresh
// (ts within ttl of now) — a write left behind by a refresh whose view was
// closed or task cancelled mid-flight must expire, not spin forever. The
// timestamp is coerced with Number(): shared() may hand back numeric strings.
export function pendingIds(payload, mirror, now = Date.now(), ttl = 60_000) {
  const pick = (ts, ids) => {
    const t = Number(ts);
    return Number.isFinite(t) && t > 0 && now - t <= ttl && Array.isArray(ids)
      ? ids.filter((id) => ALL_IDS.includes(id))
      : null;
  };
  if (Array.isArray(payload)) {
    const fromStore = pick(payload[0], payload[1]);
    if (fromStore) return new Set(fromStore);
  }
  const fromMirror = pick(mirror?.ts, mirror?.ids);
  return fromMirror ? new Set(fromMirror) : new Set();
}

// Snapshot a view should render: the fresher of the module mirror and the
// view's own copy.
export function freshStatus(mirror, own) {
  if (!mirror) return own;
  if (!own) return mirror;
  return (mirror.ts ?? 0) >= (own.ts ?? 0) ? mirror : own;
}

export const clampN = (min, max, v) => Math.max(min, Math.min(max, v));

// macmon-style severity tone: the row keeps the provider's base color until
// usage is severe — amber at >=75% used, red at >=90% used (the macmon
// template's pctTone thresholds).
export function pctTone(t, pct, baseColor) {
  if (pct >= 90) return t.ansi1 ?? t.blocked ?? baseColor;
  if (pct >= 75) return t.ansi3 ?? t.done ?? baseColor;
  return baseColor;
}

export function providerBase(t, id) {
  if (id === "claude") return t.ansi4 ?? t.accent ?? t.foreground; // blue
  if (id === "codex") return t.ansi5 ?? t.accent ?? t.foreground;   // violet
  return t.ansi2 ?? t.done ?? t.foreground;                          // green
}

export function tightestWindow(p, now) {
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
export const RUN_OUT_MIN_ELAPSED = 0.1;
export const RUN_OUT_MIN_USED = 5;
export const RUN_OUT_MARGIN = 0.1;
export function runsOutIn(w, now) {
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

export function fmtDur(ms) {
  const seconds = Math.round(ms / 1000);
  if (seconds <= 0) return "0m";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

export function runOutText(inMs) {
  return `about ${fmtDur(Math.max(60_000, inMs))} left at the current pace`;
}

export function fmtPct(p) { return p == null ? "—" : `${Math.round(p)}%`; }

export function fmtReset(resetAt) {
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

export const DAY_MS = 86_400_000;
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// When a used-up limit is back, short enough to sit where its bar was (sandglass):
// "22:40" today, "Fri 09:05" within a week, else "Dec 11".
export function backAt(at, now = Date.now()) {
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

export function agoLabel(ts) {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

// Absolute local clock stamp ("16:32:05") — when the numbers were last checked.
export function clockLabel(ts) {
  if (!ts) return "never";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// One compact line per provider for the chip tooltip, including the refill time
// of empty limits and any early-run-out warning.
export function statusLine(p) {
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

export function num(x) { return typeof x === "number" && isFinite(x) ? x : null; }

// Masks anything token-shaped in text headed for persist()/the UI: a failed
// transport can echo request details, and error strings must never carry a
// credential (README privacy contract).
export function redact(text) {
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

export function normWindow(w, fallbackDurationSec = null) {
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

export function parseClaudeCreds(text) {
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

export function parseCodexCreds(text) {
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


// --- usage payload -> windows (pure transforms, used by the state probes) ---

// Claude `/api/oauth/usage` JSON -> window list (5h + weekly + model-scoped).
export function claudeUsageWindows(json) {
  const windows = [];
  const five = normWindow(json?.five_hour ?? json?.session, 18000); // 5h
  const week = normWindow(json?.seven_day ?? json?.weekly, 604800); // 7d
  if (five) windows.push({ short: "5h", label: "Current session (5-hour window)", ...five });
  if (week) windows.push({ short: "weekly", label: "Current week", ...week });
  for (const m of Array.isArray(json?.limits) ? json.limits : []) {
    const w = normWindow(m, 604800); // model-scoped limits are weekly
    if (!w) continue;
    const name = m?.display_name ?? m?.modelDisplayName ?? m?.model ?? null;
    windows.push({ short: "wk", label: `Weekly${typeof name === "string" && name ? ` · ${name}` : ""}`, ...w });
  }
  return windows;
}

// Codex `rate_limit` object -> window list. Window labels come from the limit
// length when present (the endpoint's primary/secondary order has been observed
// both ways).
export function codexUsageWindows(rl) {
  const windows = [];
  const add = (w, label, short) => {
    const n = normWindow(w);
    if (n) windows.push({ short, label, ...n });
  };
  const winLabel = (w, fallbackShort) => {
    const sec = num(w?.limit_window_seconds);
    if (sec != null && sec <= 21600) return ["5h", "Session window"];
    if (sec != null && sec >= 172800) return ["weekly", "Weekly window"];
    if (sec != null) return [`${Math.round(sec / 3600)}h`, `Window (${Math.round(sec / 3600)}h)`];
    return [fallbackShort, fallbackShort === "5h" ? "Session window" : "Weekly window"];
  };
  for (const key of ["primary_window", "secondary_window"]) {
    const w = rl?.[key];
    if (!w) continue;
    const [short, label] = winLabel(w, key === "primary_window" ? "5h" : "weekly");
    add(w, label, short);
  }
  // Per-model / code-review extras: shape varies between CLI versions —
  // render whatever parses as a plain window and skip the rest.
  for (const m of Array.isArray(rl?.additional_rate_limits) ? rl.additional_rate_limits : []) {
    const w = normWindow(m);
    if (!w) continue;
    const name = m?.model_name ?? m?.display_name ?? m?.rate_limit_type ?? null;
    windows.push({ short: "extra", label: `Additional${typeof name === "string" && name ? ` · ${name}` : ""}`, ...w });
  }
  const cr = normWindow(rl?.code_review_rate_limit);
  if (cr) windows.push({ short: "cr", label: "Code review", ...cr });
  return windows;
}

// --- CLI discovery (pure, platform-aware) ---

// Error text from a failed spawn when the binary simply is not there. Covers
// POSIX ("not found", ENOENT) and Windows ("The system cannot find the file
// specified") wording, so the candidate loop can move on instead of treating
// it as a real launch failure.
export function isMissingBinaryError(message) {
  return /not found|ENOENT|no such file|cannot find the (?:file|path)|can't find the file|system cannot find the (?:file|path)|not recognized/i
    .test(String(message ?? ""));
}

// Antigravity CLI install locations:
//  - macOS/Linux: ~/.local/bin/agy (install.sh)
//  - Windows:     %LOCALAPPDATA%\agy\bin\agy.exe (install.ps1 / install.cmd)
//    The Windows installer writes a literal %LOCALAPPDATA% entry to the user
//    PATH, which the app's inherited environment does not expand — so the
//    plain `agy` lookup fails and the absolute path must be tried.
// The trailing bare names cover custom installs that are properly on PATH.
export function agyCandidates(platform, homeDir) {
  const h = String(homeDir ?? "").replace(/[\\/]+$/, "");
  const win = platform === "windows";
  const winHome = win && (/^[A-Za-z]:[\\/]/.test(h) || h.startsWith("\\\\"));
  const out = [];
  if (winHome) {
    out.push(`${h}\\AppData\\Local\\agy\\bin\\agy.exe`);
    out.push(`${h}\\AppData\\Local\\agy\\bin\\agy`);
    out.push(`${h}\\.local\\bin\\agy.exe`);
    out.push(`${h}\\.local\\bin\\agy`);
  } else if (h) {
    // Unix hosts, and WSL (platform stays "windows" but home is a distro path).
    out.push(`${h}/.local/bin/agy`);
  }
  if (win) out.push("agy.exe", "agy");
  else out.push("agy");
  return out;
}

// Claude Code CLI locations — only used to read the version for the
// User-Agent header. Windows native installs land in %USERPROFILE%\.local\bin;
// npm shims (*.cmd) are handled by the caller through `cmd /c`.
export function claudeCandidates(platform, homeDir) {
  const h = String(homeDir ?? "").replace(/[\\/]+$/, "");
  const win = platform === "windows";
  const winHome = win && (/^[A-Za-z]:[\\/]/.test(h) || h.startsWith("\\\\"));
  const out = [];
  if (winHome) {
    out.push(`${h}\\.local\\bin\\claude.exe`);
    out.push(`${h}\\.local\\bin\\claude`);
  } else if (h) {
    out.push(`${h}/.local/bin/claude`);
  }
  out.push(...(win ? ["claude.exe", "claude"] : ["claude"]));
  return out;
}

// `agy usage --json` payload -> window list (API reports remaining fractions).
export function agyUsageWindows(j) {
  const windows = [];
  const groups = j?.command?.data?.groups;
  if (!Array.isArray(groups)) return windows;
  for (const g of groups) {
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const rem = num(b?.remaining_fraction);
      if (rem == null) continue;
      const pct = Math.max(0, Math.min(100, (1 - rem) * 100));
      let resetAt = null;
      if (typeof b?.reset_time === "string") { const t = Date.parse(b.reset_time); if (!isNaN(t)) resetAt = t; }
      const win = typeof b?.window === "string" ? b.window : "";
      const short = /week/i.test(win) || /week/i.test(b?.name ?? "") ? "weekly"
        : /5|hour|session/i.test(win) || /five/i.test(b?.name ?? "") ? "5h" : "quota";
      const durationSec = short === "weekly" ? 604800 : short === "5h" ? 18000 : null;
      windows.push({ short, label: b?.name ?? g?.name ?? "Quota", pct, resetAt, durationSec });
    }
  }
  return windows;
}
