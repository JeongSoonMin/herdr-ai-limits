import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, closeOverlay, exec, home, openOverlay, props, readTextFile, settings, theme, window, writeTextFile } from "herdr";

// AI coding-agent usage limits for Claude Code, OpenAI Codex and Google
// Antigravity in one sidebar chip + detail dialog. Everything is READ-ONLY:
// credentials are discovered but never written to disk, shared state or logs.
//
// Data paths per provider:
//  - Claude:      OAuth access token from ~/.claude/.credentials.json or the
//                 macOS keychain ("Claude Code-credentials" / "Claude Code"),
//                 then GET api.anthropic.com/api/oauth/usage via curl with a
//                 claude-code User-Agent (the endpoint rate-limits other UAs).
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
const POLL_MS = 60_000;          // gentle: usage moves with activity, not ms-by-ms
const STALE_AFTER = 10 * 60_000; // numbers older than this get a "stale" mark

let UA_CACHE = null;      // module scope: one `claude --version` per source version
let lastStatus = null;    // module mirror so hot-reloaded copies render instantly
let dataFile = null;
try { dataFile = `${appHome()}/data/ai-limits/status.json`; } catch { /* no app home */ }
let lastWritten = null;   // CAS expected content for writeTextFile

function persist(st) {
  if (!dataFile) return;
  const text = JSON.stringify(st);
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

// --- macmon-style visual helpers -------------------------------------------

const clampN = (min, max, v) => Math.max(min, Math.min(max, v));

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

const MAX_HIST = 16; // sparkline samples per provider (macmon sidebar uses 16)

function pushHist(hist, id, pct) {
  const arr = Array.isArray(hist?.[id]) ? hist[id].slice() : [];
  arr.push(clampN(0, 100, pct));
  return arr.length > MAX_HIST ? arr.slice(arr.length - MAX_HIST) : arr;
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

async function curlJson(host, path, hdrs) {
  // curl (not fetch): custom headers keep us out of provider-specific
  // rate-limit buckets and let us read the HTTP code reliably.
  const r = await exec(
    "curl",
    ["-sS", "-m", "20", "-w", "\n__CODE__%{http_code}", `https://${host}${path}`, ...hdrs],
    { timeout: 25000 },
  );
  const out = r?.stdout ?? "";
  const i = out.lastIndexOf("\n__CODE__");
  const code = i >= 0 ? parseInt(out.slice(i + 8), 10) : NaN;
  const body = i >= 0 ? out.slice(0, i) : out;
  let json = null;
  try { json = JSON.parse(body); } catch { /* non-JSON body */ }
  return { code, json };
}

// Normalizes a "used percent + reset" window object from any of the providers.
function normWindow(w) {
  if (!w || typeof w !== "object") return null;
  const pct = num(w.utilization) ?? num(w.used_percentage) ?? num(w.percent);
  if (pct == null) return null;
  let resetAt = null;
  const r = w.resets_at ?? w.reset_at ?? w.resetsAt ?? null;
  if (typeof r === "number") resetAt = r > 1e12 ? r : r * 1000; // epoch s or ms
  else if (typeof r === "string") { const t = Date.parse(r); if (!isNaN(t)) resetAt = t; }
  return { pct: Math.max(0, Math.min(100, pct)), resetAt };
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

async function claudeState() {
  const st = { id: "claude", label: "Claude Code", status: "none", accountText: "", source: null, err: null, windows: [] };
  // 1) plaintext credentials file (created on some platforms/logins)
  let oauth = null;
  try {
    const c = parseClaudeCreds(await readTextFile(`${home()}/.claude/.credentials.json`));
    if (c) { oauth = c; st.source = "~/.claude/.credentials.json"; }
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
  // account email is plain metadata in ~/.claude.json (display only)
  let email = null;
  try {
    const j = JSON.parse(await readTextFile(`${home()}/.claude.json`));
    email = j?.oauthAccount?.emailAddress ?? null;
  } catch { /* fine without */ }

  if (!oauth) return st; // none/apikey modes carry no subscription numbers to fetch
  try {
    const ua = await claudeVersion();
    const { code, json } = await curlJson(CLAUDE_HOST, CLAUDE_USAGE_PATH, [
      "-H", `Authorization: Bearer ${oauth.accessToken}`,
      "-H", `anthropic-beta: ${OAUTH_BETA}`,
      "-H", `User-Agent: ${ua}`,
    ]);
    if (code === 200 && json) {
      const five = normWindow(json.five_hour ?? json.session);
      const week = normWindow(json.seven_day ?? json.weekly);
      if (five) st.windows.push({ short: "5h", label: "Current session (5-hour window)", ...five });
      if (week) st.windows.push({ short: "weekly", label: "Current week", ...week });
      for (const m of Array.isArray(json.limits) ? json.limits : []) {
        const w = normWindow(m);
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
    st.status = "error"; st.err = String(e?.message ?? e).slice(0, 120);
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

async function codexState() {
  const st = { id: "codex", label: "Codex", status: "none", accountText: "", source: null, err: null, windows: [] };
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
    const hdrs = ["-H", `Authorization: Bearer ${cauth.accessToken}`];
    if (cauth.accountId) hdrs.push("-H", `ChatGPT-Account-Id: ${cauth.accountId}`);
    const { code, json } = await curlJson(CODEX_HOST, CODEX_USAGE_PATH, hdrs);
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
    st.status = "error"; st.err = String(e?.message ?? e).slice(0, 120);
  }
  return st;
}

// --- provider: Google Antigravity ----------------------------------------------

async function agyState() {
  const st = { id: "antigravity", label: "Antigravity", status: "none", accountText: "", source: null, err: null, windows: [] };
  // Prefer the absolute install path: the app process may not have ~/.local/bin in PATH.
  const candidates = [`${home()}/.local/bin/agy`, "agy"];
  let r = null, launched = false;
  for (const bin of candidates) {
    try { r = await exec(bin, ["usage", "--json"], { timeout: 40000 }); launched = true; break; }
    catch (e) {
      const m = String(e?.message ?? e);
      if (!/not found|ENOENT|no such file/i.test(m)) { r = null; break; } // real failure, not a missing binary
    }
  }
  if (!launched && !r) {
    st.status = "unavailable";
    st.err = "agy CLI not installed — install Antigravity CLI to see quotas here.";
    return st;
  }
  let j = null;
  try { j = JSON.parse((r?.stdout ?? "").trim()); } catch { /* fall through */ }
  const text = `${r?.stdout ?? ""} ${r?.stderr ?? ""}`.trim();
  if (!j || j.status !== "SUCCESS") {
    st.status = "none";
    st.err = /sign[- ]?in|log ?in|auth/i.test(text)
      ? "Not signed in — run `agy login` with your Google account."
      : (text.split("\n")[0] || "agy usage returned no data.").slice(0, 140);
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
      st.windows.push({ short, label: b?.name ?? g?.name ?? "Quota", pct, resetAt });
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
  const h = Math.floor(diff / 3600000);
  const m = Math.round((diff % 3600000) / 60000);
  return `resets ${hhmm} · in ${h > 0 ? `${h}h ` : ""}${m}m`;
}

function levelColor(t, pct) {
  if (pct == null) return t.dim;
  if (pct >= 90) return t.blocked;
  if (pct >= 70) return "#d9a441"; // amber works on both light and dark themes
  return t.done;
}

function agoLabel(ts) {
  if (!ts) return "never";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

// One compact line per provider for the chip tooltip.
function statusLine(p, t) {
  if (!p) return "";
  if (p.status === "ok" && p.windows.length) {
    const ws = p.windows.map((w) => `${w.short} ${fmtPct(w.pct == null ? null : clampN(0, 100, 100 - w.pct))}${w.resetAt ? ` (${fmtReset(w.resetAt).replace("resets ", "")})` : ""}`).join(" · ");
    return `${p.label}: ${ws}`;
  }
  if (p.err) return `${p.label}: ${p.err}`;
  const hints = {
    apikey: "API-key mode — no subscription limits",
    none: "Not signed in",
    unavailable: "CLI not installed",
  };
  return `${p.label}: ${hints[p.status] ?? p.status}`;
}

// --- the mod -------------------------------------------------------------------

export default class AiLimits extends View {
  init(_props, cx) {
    this.p = props() ?? {};
    this.isOverlay = Boolean(this.p.overlay);
    this.s = lastStatus; // instant render from the module mirror
    this.barsW = 0;      // measured width for progress-bar fills
    if (checking()) return;

    // Disk backup survives restarts/hot reloads when the mirror is empty.
    if (!this.s && dataFile) {
      cx.spawn(async (scx) => {
        try {
          const t = await readTextFile(dataFile);
          if (t) {
            const j = JSON.parse(t);
            if (j && Array.isArray(j.providers)) { lastStatus = j; this.s = j; scx.notify(); }
          }
        } catch { /* no backup yet */ }
      });
    }

    if (this.isOverlay) {
      this.handle = cx.focus_handle();
      // Fresh numbers the moment the dialog opens.
      cx.spawn(async (acx) => { await this.refresh(); try { acx.notify(); } catch {} });
    } else {
      this.startPoller(cx);
    }
  }

  close() { /* nothing held outside gpui state */ }

  startPoller(cx) {
    cx.spawn(async (cx) => {
      for (;;) {
        try {
          // Poll gently while the window is hidden; still refresh when shown.
          const w = window();
          if (!w || w.visible !== false) {
            await this.refresh();
            cx.notify();
          }
        } catch (e) {
          // A replaced/closed build throws on the next cx use: end the loop.
          const msg = String(e?.message ?? e);
          if (/no longer valid|reloaded|closed/i.test(msg)) break;
        }
        await cx.sleep(POLL_MS);
      }
    });
  }

  async refresh() {
    // Providers are independent: fetch all three concurrently, each failure-isolated.
    const [cl, cx2, ag] = await Promise.all([
      claudeState().catch((e) => ({ id: "claude", label: "Claude Code", status: "error", accountText: "", source: null, err: String(e?.message ?? e).slice(0, 120), windows: [] })),
      codexState().catch((e) => ({ id: "codex", label: "Codex", status: "error", accountText: "", source: null, err: String(e?.message ?? e).slice(0, 120), windows: [] })),
      agyState().catch((e) => ({ id: "antigravity", label: "Antigravity", status: "error", accountText: "", source: null, err: String(e?.message ?? e).slice(0, 120), windows: [] })),
    ]);
    // Sparkline history per provider's primary window (macmon-style).
    const hist = { ...(this.s?.hist ?? {}) };
    for (const p of [cl, cx2, ag]) {
      const w = (p.windows ?? [])[0];
      if (w && typeof w.pct === "number") hist[p.id] = pushHist(hist, p.id, w.pct);
    }
    const next = { ts: Date.now(), providers: [cl, cx2, ag], hist };
    this.s = next;
    lastStatus = next;
    persist(next);
  }

  startRefresh(cx) {
    // The click's sync cx only lives for this frame; the task owns its own.
    cx.spawn(async (acx) => { await this.refresh(); try { acx.notify(); } catch {} });
  }

  openDetail() {
    openOverlay({ mod: "ai-limits", kind: "dialog", width: 500, height: 540 });
  }

  // ------------------------------------------------------------------- chip

  sparkline(t, values, color, count) {
    const slice = (Array.isArray(values) ? values : []).slice(-count);
    const padCount = Math.max(0, count - slice.length);
    const bars = [];
    for (let i = 0; i < padCount; i++) bars.push(div().w(2).h(2).rounded(1).bg(t.hover));
    for (let i = 0; i < slice.length; i++) {
      const h = clampN(2, 11, Math.round((slice[i] / 100) * 11));
      bars.push(div().w(2).h(h).rounded(1).bg(color).when(i !== slice.length - 1, (el) => el.opacity(0.55)));
    }
    return h_flex().h(11).gap(1).items_end().children(bars);
  }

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

  // Sidebar row per provider: full name + REMAINING percent (tone still keys
  // off usage severity), with a thin gauge below that fills by remaining.
  chipMetricRow(t, p) {
    const w = (p.windows ?? [])[0] ?? null;
    const pct = w?.pct ?? null;
    const base = providerBase(t, p.id);
    const color = pct == null ? t.muted ?? t.dim : pctTone(t, pct, base);
    const trackPx = clampN(100, 420, Math.round(this.measuredWidth ?? 244) - 24);
    const rem = pct == null ? null : clampN(0, 100, 100 - pct);
    const fillPx = rem == null || rem <= 0 ? 0 : clampN(2, trackPx, Math.round((trackPx * rem) / 100));
    return v_flex()
      .id(`ail-metric-${p.id}`)
      .gap(3)
      .tooltip(statusLine(p))
      .child(h_flex().items_center().justify_between().gap(6)
        .child(div().text_size(11.5).font_medium().text_color(t.muted ?? t.dim).truncate().child(p.label ?? p.id))
        .child(div().text_size(11.5).font_medium().text_color(color)
          .child(fmtPct(rem))))
      .child(h_flex().w(trackPx).h(4).rounded(2).bg(t.hover).overflow_hidden()
        .when(fillPx > 0, (el) => el.child(div().w(fillPx).h(4).rounded(2).bg(color))));
  }

  renderChip(t) {
    const s = this.s;
    const providers = s?.providers ?? [];
    // Worst window across all providers drives the header badge + footer.
    let worst = null;
    for (const p of providers) {
      for (const w of p.windows ?? []) if (!worst || w.pct > worst.w.pct) worst = { p, w };
    }
    const muted = t.muted ?? t.dim;
    const badgeColor = s && worst ? pctTone(t, worst.w.pct, muted) : muted;
    const badgeRem = worst ? clampN(0, 100, 100 - worst.w.pct) : null;
    const badge = !s ? "…" : worst ? `${worst.p.label ?? worst.p.id} ${fmtPct(badgeRem)}` : "no data";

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
      .child(h_flex().id("ai-limits-title").gap(6).items_center()
        .tooltip("AI usage limits · Claude / Codex / Antigravity · polls every 60s")
        .child("AI limits")
        .child(div().text_size(11).text_color(badgeColor).child(badge)))
      .child(h_flex().gap(2).items_center()
        .child(this.actionButton(t, "ail-refresh-chip", "⟳", "Refresh now", (_e, cx) => this.startRefresh(cx)))
        .child(this.actionButton(t, "ail-popout", "↗", "Open AI limits detail", () => this.openDetail())));

    let footer = null;
    if (s) {
      let rightSide = null;
      if (worst) {
        rightSide = h_flex().flex_none().gap(4).items_center()
          .child(div().text_color(pctTone(t, worst.w.pct, providerBase(t, worst.p.id))).truncate().child(`${worst.p.label ?? worst.p.id} ${fmtPct(clampN(0, 100, 100 - worst.w.pct))}`))
          .child(div().text_color(t.dim).child("/"))
          .child(div().text_color(t.dim).truncate().child(fmtReset(worst.w.resetAt)));
      }
      footer = h_flex().pt(2).items_center().justify_between().text_size(11)
        .child(div().text_color(t.dim).truncate().child(`updated ${agoLabel(s.ts)} · read-only`))
        .when(Boolean(rightSide), (el) => el.child(rightSide));
    }

    const bodyContent = providers.length
      ? [...providers.map((p) => this.chipMetricRow(t, p)), ...(footer ? [footer] : [])]
      : [div().py(6).text_size(11.5).text_color(t.dim).child("Looking up Claude / Codex / Antigravity…")];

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

  barRow(t, idSeed, label, w) {
    const pct = w?.pct ?? null;
    const color = levelColor(t, pct);
    const rem = pct == null ? null : clampN(0, 100, 100 - pct);
    const mw = this.measuredWidth ?? 0;
    const trackPx = this.barsW > 0 ? this.barsW
      : (mw >= 124 ? Math.min(420, Math.max(100, Math.round(mw - 24))) : 0);
    const fillW = trackPx > 0 && rem != null && rem > 0 ? Math.max(2, Math.round((trackPx * rem) / 100)) : 0;
    return v_flex()
      .gap(4)
      .py(7)
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(12).font_medium().truncate().child(label))
        .child(div().text_size(12).font_semibold().text_color(color).child(fmtPct(rem))))
      .child(div().id(idSeed).on_size_change((sz, cx) => { const wpx = Math.round(sz.width); if (Math.abs(wpx - this.barsW) >= 2) { this.barsW = wpx; cx.notify(); } })
        .h(7).rounded(4).bg(t.raised)
        .child(div().h(7).rounded(4).w(fillW).bg(color)))
      .when(Boolean(w?.resetAt), (el) => el.child(
        div().text_size(10.5).text_color(t.dim).child(fmtReset(w.resetAt)),
      ));
  }

  providerSection(t, idx, p) {
    const self = this;
    let statusText = "", statusColor = t.dim;
    if (p.status === "ok") {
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
    if ((p.windows ?? []).length) {
      p.windows.forEach((w, wi) => body.push(this.barRow(t, `ail-bar-${idx}-${wi}`, w.label, w)));
    } else if (hints[p.id]?.[p.status] || (p.err && p.status !== "unavailable")) {
      const text = hints[p.id]?.[p.status] ?? p.err;
      body.push(div().py(4).text_size(11).text_color(t.dim).child(text));
    } else if (!p.err) {
      body.push(div().py(4).text_size(11).text_color(t.dim).child("Waiting for the first lookup…"));
    }

    return v_flex()
      .gap(2)
      .pb(10)
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(13).font_semibold().child(p.label))
        .child(div().flex_shrink(1).min_w(0).ml(10).text_size(10.5).text_color(statusColor).truncate().child(statusText)))
      .children(body);
  }

  renderDetail(t) {
    const p = props() ?? {};
    const s = this.s;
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
      .child(div().pt(8).flex_1().min_h(0).overflow_y_scrollbar()
        .when(!s, (el) => el.child(
          div().py(10).text_size(11.5).text_color(t.dim).child("Looking up Claude / Codex / Antigravity auth…"),
        ))
        .when(Boolean(s), (el) => el.children((s.providers ?? []).map((prov, i) => this.providerSection(t, i, prov))))
      )
      // footer
      .child(h_flex().items_center().pt(10)
        .child(div().flex_1().text_size(10).text_color(t.dim).truncate()
          .child(s ? `updated ${agoLabel(s.ts)} · read-only credential discovery` : ""))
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