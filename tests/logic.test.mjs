// Pure-logic tests for ai-limits (mods/ai-limits/logic.js): credential
// parsing, window normalization, run-out math and formatting.
// Run from the repo root: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  sanitizePrefs, prefsBlob, trackedProviders, freshStatus, pendingIds,
  clampN, pctTone, providerBase, tightestWindow, runsOutIn, fmtDur, runOutText,
  num, redact, normWindow, parseClaudeCreds, parseCodexCreds,
  fmtPct, fmtReset, backAt, agoLabel, clockLabel, statusLine,
  claudeUsageWindows, codexUsageWindows, agyUsageWindows,
  agyCandidates, claudeCandidates, isMissingBinaryError,
} from "../mods/ai-limits/logic.js";

const NOW = Date.parse("2026-12-25T12:00:00Z");

test("normWindow reads percent / reset aliases and clamps", () => {
  assert.deepEqual(normWindow({ used_percentage: 42, resets_at: 1000 }), { pct: 42, resetAt: 1_000_000, durationSec: null });
  assert.deepEqual(normWindow({ utilization: 150, reset_at: 1_700_000_000_000, limit_window_seconds: 18000 }), { pct: 100, resetAt: 1_700_000_000_000, durationSec: 18000 });
  assert.deepEqual(normWindow({ percent: -5, resetsAt: "2027-01-01T00:00:00Z" }, 604800), { pct: 0, resetAt: Date.parse("2027-01-01T00:00:00Z"), durationSec: 604800 });
  assert.equal(normWindow({}), null);
  assert.equal(normWindow(null), null);
  assert.equal(normWindow({ pct: 50 }), null); // `pct` is not a source field
});

test("redact masks token-shaped strings", () => {
  assert.equal(redact("Authorization: Bearer abc123"), "Authorization: [redacted]");
  assert.equal(redact("key sk-ant-api03-xyz"), "key [redacted]");
  assert.equal(redact("jwt eyJhbGciOi.abc.def"), "jwt [redacted]");
  assert.equal(redact("plain error"), "plain error");
  assert.equal(redact(null), "");
});

test("parseClaudeCreds accepts OAuth, rejects API keys and junk", () => {
  assert.deepEqual(parseClaudeCreds(JSON.stringify({ claudeAiOauth: { accessToken: "tok", subscriptionType: "max" } })),
    { accessToken: "tok", subscriptionType: "max" });
  assert.equal(parseClaudeCreds(JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-api03-x" } })), null);
  assert.equal(parseClaudeCreds("not json"), null);
  assert.equal(parseClaudeCreds(""), null);
});

test("parseCodexCreds requires a JWT-shaped access token", () => {
  const jwt = "eyJhbGciOi.abc.def";
  assert.deepEqual(parseCodexCreds(JSON.stringify({ tokens: { access_token: jwt, account_id: "a1" } })),
    { accessToken: jwt, accountId: "a1" });
  assert.equal(parseCodexCreds(JSON.stringify({ tokens: { access_token: "sk-proj-xyz" } })), null);
  assert.equal(parseCodexCreds(JSON.stringify({ access_token: "eyJ.only" })), null);
});

test("claudeUsageWindows maps five_hour / seven_day / model limits", () => {
  const w = claudeUsageWindows({
    five_hour: { utilization: 30, resets_at: 1766683200 },
    seven_day: { utilization: 80, resets_at: 1767000000 },
    limits: [{ display_name: "Sonnet", utilization: 10, resets_at: 1767000000 }],
  });
  assert.equal(w.length, 3);
  assert.equal(w[0].short, "5h"); assert.equal(w[0].durationSec, 18000);
  assert.equal(w[1].short, "weekly"); assert.equal(w[2].label, "Weekly · Sonnet");
});

test("codexUsageWindows labels by window length, not primary/secondary order", () => {
  const w = codexUsageWindows({
    primary_window: { used_percentage: 90, limit_window_seconds: 604800, resets_at: 1767000000 },
    secondary_window: { used_percentage: 10, limit_window_seconds: 18000, resets_at: 1766683200 },
    code_review_rate_limit: { used_percentage: 5, resets_at: 1767000000 },
  });
  assert.deepEqual(w.map((x) => x.short), ["weekly", "5h", "cr"]);
});

test("agyUsageWindows converts remaining fraction to used percent", () => {
  const w = agyUsageWindows({ command: { data: { groups: [{ name: "G", buckets: [
    { name: "Weekly quota", window: "weekly", remaining_fraction: 0.25, reset_time: "2027-01-01T00:00:00Z" },
    { name: "Session", window: "5-hour", remaining_fraction: 1, reset_time: "2026-12-25T17:00:00Z" },
  ] }] } } });
  assert.equal(w[0].pct, 75); assert.equal(w[0].short, "weekly");
  assert.equal(w[1].pct, 0); assert.equal(w[1].short, "5h");
  assert.deepEqual(agyUsageWindows({}), []);
});

test("CLI candidates cover platform install paths", () => {
  const mac = agyCandidates("macos", "/Users/me");
  assert.equal(mac[0], "/Users/me/.local/bin/agy");
  assert.ok(mac.includes("agy"));
  assert.ok(!mac.some((p) => p.includes("AppData")));

  const win = agyCandidates("windows", "C:\\Users\\me");
  assert.equal(win[0], "C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe");
  assert.ok(win.includes("C:\\Users\\me\\.local\\bin\\agy.exe"));
  assert.ok(win.includes("agy.exe"));
  assert.ok(win.includes("agy"));
  // No mixed separators on the official Windows path.
  assert.ok(!win[0].includes("/"));

  // WSL: platform stays "windows" but home is a distro path.
  const wsl = agyCandidates("windows", "/home/me");
  assert.equal(wsl[0], "/home/me/.local/bin/agy");
  assert.ok(!wsl.some((p) => p.includes("AppData")));
  assert.ok(wsl.includes("agy"));

  const claudeWin = claudeCandidates("windows", "C:\\Users\\me");
  assert.equal(claudeWin[0], "C:\\Users\\me\\.local\\bin\\claude.exe");
  assert.ok(claudeWin.includes("claude"));
  assert.equal(claudeCandidates("macos", "/Users/me")[0], "/Users/me/.local/bin/claude");
});

test("isMissingBinaryError recognizes POSIX and Windows spawn failures", () => {
  assert.ok(isMissingBinaryError("failed to start agy: No such file or directory (os error 2)"));
  assert.ok(isMissingBinaryError("program not found"));
  assert.ok(isMissingBinaryError("The system cannot find the file specified. (os error 2)"));
  assert.ok(isMissingBinaryError("'agy' is not recognized as an internal or external command"));
  assert.ok(!isMissingBinaryError("timeout after 40000ms"));
  assert.ok(!isMissingBinaryError("agy usage returned no data"));
});

test("runsOutIn predicts run-out only when the pace is ahead of the reset", () => {
  // 5h window, half elapsed, 50% used -> exhausts at reset exactly: not a warning.
  assert.equal(runsOutIn({ pct: 50, durationSec: 18000, resetAt: NOW + 90 * 60000 }, NOW), null);
  // 80% used at half elapsed -> runs out well before reset.
  const inMs = runsOutIn({ pct: 80, durationSec: 18000, resetAt: NOW + 90 * 60000 }, NOW);
  assert.ok(inMs > 0 && inMs < 90 * 60000);
  // Too little used / too young / no duration -> no prediction.
  assert.equal(runsOutIn({ pct: 2, durationSec: 18000, resetAt: NOW + 90 * 60000 }, NOW), null);
  assert.equal(runsOutIn({ pct: 90, resetAt: NOW + 90 * 60000 }, NOW), null);
  assert.equal(runsOutIn({ pct: 110, durationSec: 18000, resetAt: NOW + 90 * 60000 }, NOW), null);
});

test("formatting helpers", () => {
  assert.equal(fmtDur(42 * 60000), "42m");
  assert.equal(fmtDur((3 * 60 + 12) * 60000), "3h 12m");
  assert.equal(fmtDur((4 * 1440 + 2 * 60) * 60000), "4d 2h");
  assert.equal(fmtDur(-5), "0m");
  assert.equal(runOutText(42 * 60000), "about 42m left at the current pace");
  assert.equal(fmtPct(null), "—"); assert.equal(fmtPct(66.6), "67%");
  assert.equal(agoLabel(0), "never");
  assert.equal(agoLabel(Date.now() - 5000), "5s ago");
  const nowReal = Date.now();
  assert.equal(agoLabel(nowReal - 65_000), "1m ago");
  assert.equal(clockLabel(Date.parse("2026-12-25T16:32:05")), "16:32:05");
  assert.equal(fmtReset(null), "");
  assert.match(fmtReset(Date.now() + 3600_000), /resets .* · in 1h 0m/);
  assert.equal(backAt(null), "");
  assert.equal(backAt(NOW, NOW), new Date(NOW).toTimeString().slice(0, 5));
});

test("tightestWindow skips passed resets and picks max pct", () => {
  const p = { windows: [
    { pct: 95, resetAt: NOW - 1 },
    { pct: 40, resetAt: NOW + 1000 },
    { pct: 60, resetAt: NOW + 1000 },
  ] };
  assert.equal(tightestWindow(p, NOW).pct, 60);
  assert.equal(tightestWindow({ windows: [] }, NOW), null);
});

test("pctTone thresholds", () => {
  const t = { ansi1: "red", ansi3: "amber" };
  assert.equal(pctTone(t, 90, "base"), "red");
  assert.equal(pctTone(t, 75, "base"), "amber");
  assert.equal(pctTone(t, 74, "base"), "base");
});

test("prefs helpers sanitize and merge only booleans for known ids", () => {
  assert.deepEqual(sanitizePrefs({ claude: false, codex: true, bogus: 1 }), { claude: false, codex: true });
  assert.equal(sanitizePrefs({}), null);
  assert.equal(sanitizePrefs("x"), null);
  assert.deepEqual(prefsBlob({ claude: false, codex: true }), { claude: false, codex: true, antigravity: true });
});

test("trackedProviders drops paused ids; freshStatus picks the fresher", () => {
  const status = { providers: [{ id: "claude" }, { id: "codex" }] };
  assert.deepEqual(trackedProviders(status, {}).map((p) => p.id), ["claude", "codex"]);
  assert.deepEqual(trackedProviders(status, { codex: false }).map((p) => p.id), ["claude"]);
  assert.deepEqual(freshStatus({ ts: 2 }, { ts: 1 }).ts, 2);
  assert.deepEqual(freshStatus(null, { ts: 1 }).ts, 1);
  assert.equal(freshStatus(null, null), null);
});

test("pendingIds shows fresh shared pending, falls back to fresh mirror", () => {
  const now = 1_000_000;
  assert.deepEqual([...pendingIds([now - 1000, ["claude", "codex"]], { ts: 0, ids: [] }, now)], ["claude", "codex"]);
  // String timestamp from the shared store is coerced.
  assert.deepEqual([...pendingIds([String(now - 1000), ["antigravity"]], { ts: 0, ids: [] }, now)], ["antigravity"]);
  // Store unavailable (null payload) -> fresh mirror.
  assert.deepEqual([...pendingIds(null, { ts: now - 1000, ids: ["codex"] }, now)], ["codex"]);
  // Empty pending is empty, not a spinner.
  assert.deepEqual([...pendingIds([now, []], { ts: now, ids: [] }, now)], []);
  // Unknown ids are filtered.
  assert.deepEqual([...pendingIds([now, ["claude", "bogus"]], { ts: 0, ids: [] }, now)], ["claude"]);
});

test("pendingIds expires stale writes instead of spinning forever", () => {
  const now = 1_000_000;
  const ttl = 60_000;
  // The bug: a stale shared payload fell back to a timestamp-less mirror and
  // kept the spinner on indefinitely. Both sources stale -> empty.
  assert.deepEqual([...pendingIds([now - ttl - 1, ["claude"]], { ts: now - ttl - 1, ids: ["claude"] }, now, ttl)], []);
  // Stale shared but fresh mirror (store write raced) -> mirror wins.
  assert.deepEqual([...pendingIds([now - ttl - 1, ["claude"]], { ts: now - 1000, ids: ["codex"] }, now, ttl)], ["codex"]);
  // Junk payloads never spin.
  for (const junk of [null, "x", [NaN, ["claude"]], [-5, ["claude"]], [now, "claude"], [now, null]]) {
    assert.deepEqual([...pendingIds(junk, { ts: 0, ids: [] }, now, ttl)], [], `junk: ${JSON.stringify(junk)}`);
  }
});

test("statusLine renders windows and error states", () => {
  const ok = statusLine({ label: "Codex", status: "ok", windows: [{ short: "5h", pct: 30, resetAt: NOW + 3600_000 }] });
  assert.match(ok, /^Codex: 5h 70%/);
  assert.equal(statusLine({ label: "Claude Code", status: "apikey" }), "Claude Code: API-key mode — no subscription limits");
  assert.equal(statusLine({ label: "Antigravity", status: "error", err: "boom" }), "Antigravity: boom");
  assert.equal(statusLine(null), "");
  assert.equal(clampN(0, 100, 150), 100);
  assert.equal(num("5"), null); assert.equal(num(5), 5);
});
