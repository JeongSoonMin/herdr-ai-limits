# AI limits

A privacy-preserving usage-quota panel for Herdr's sidebar: one macmon-style chip showing **Claude Code**, **Codex** and **Antigravity** quotas side by side — full-name rows showing remaining percent over thin gauges — plus a detail dialog with per-window bars, reset countdowns and sign-in guidance.

![AI limits](preview.png)

## What you see

- **Sidebar panel (`196px` tall, `min: 84`, `max: 360`):**
  - **Header (`30px`):** `AI limits` title + a badge with the tightest window's full provider name + remaining percent (tone still keyed to usage: amber at ≥75% used, red at ≥90%), and two right-aligned controls: `⟳` refresh-now and `↗` pop-out detail dialog.
  - **Metric rows (full names):** muted provider label (`Claude Code` / `Codex` / `Antigravity`, truncated), right-aligned **remaining** percent colored by usage severity via the provider base tone (Claude blue `ansi4`, Codex violet `ansi5`, Antigravity green `ansi2`; shifting to `ansi3` at ≥75% used and `ansi1` at ≥90%), and a `4px` rounded gauge below that fills with the remaining fraction, sized dynamically to the measured panel width. Providers without numbers still render their row with a dim `–` value; hover shows the state text (`API-key mode — no subscription limits`, `Not signed in`, CLI missing, or the error).
  - **Bottom summary row:** `updated <ago> · read-only` on the left; tightest window's remaining percent + local-time reset countdown (e.g. `Antigravity 0% / resets 18:36 · in 70h 55m`) on the right, tone-colored like the badge.
- **Detail dialog (`500×540`, opens via `↗`, a panel click, or the palette):** header + one scrollable section per provider — status line (plan / API-key mode / not signed in), remaining-percent bar rows (gauges fill by remaining) with reset countdowns for each quota window, guidance text when there is no data (`claude auth login`, install + `codex login`, `agy login`, AI Studio note for API-key Antigravity sign-ins) — and a footer with last-updated info and a `Refresh now` button.
- **Loading state:** before the first poll finishes, rows are replaced by a single dim "Looking up Claude / Codex / Antigravity…" line; data older than 10 minutes is marked stale ("no recent data").

## How it behaves

- **Polling:** every `60s` while the Herdr window is visible (poll loop skips ticks when `window().visible === false`). All three providers are fetched concurrently (`Promise.all`) with per-provider failure isolation — one failing provider never blanks the others.
- **Claude Code:** discovers an OAuth access token read-only from `~/.claude/.credentials.json` (`.claudeAiOauth.accessToken`) or, failing that, macOS Keychain items `Claude Code-credentials` / `Claude Code` (`security find-generic-password -s <svc> -w`). Values starting with the Anthropic API-key prefix are classified as "API key mode" (no subscription numbers exist) instead of being sent to the endpoint. Then curls `GET api.anthropic.com/api/oauth/usage` with `Authorization: Bearer …`, `anthropic-beta: oauth-2025-04-20`, and a `User-Agent: claude-code/<version>` header (version probed once via `claude --version`, defaulting to `2.1.80`) — the endpoint rate-limit-buckets foreign User-Agua and persistent 429s them without it. Maps `five_hour` / `seven_day` (+ optional per-model `limits[]`) to windows `{used %, resets_at}`.
- **Codex:** discovers credentials read-only from `~/.codex/auth.json` (`tokens.access_token`, `tokens.account_id`) or Keychain item `Codex Auth`. Access tokens are treated as JWTs by shape (`eyJ` prefix, three dot-separated parts) — anything else (e.g. an API key) is "API key mode" / not-signed-in rather than sent to the endpoint. Then curls `GET chatgpt.com/backend-api/wham/usage` with `Authorization: Bearer …` and optional `ChatGPT-Account-Id`. Window labels are derived from `limit_window_seconds` (≤6h → "5-hour session window", ≥48h → weekly), never from positional order. A 401 shows an expired-token hint ("open Codex once — it refreshes on use") because the mod deliberately does NOT refresh tokens itself.
- **Antigravity:** runs `agy usage --json` (official CLI command, v1.5.22+), trying `${home()}/.local/bin/agy` first and plain `agy` second (the app process may not have `~/.local/bin` on PATH). Parses `.command.data.groups[].buckets[]`: `remaining_fraction` is the REMAINING fraction (used % = 1 − remaining), `reset_time` is ISO-8601. Non-SUCCESS output matching sign-in/auth words becomes "Not signed in — run `agy login`"; a missing binary becomes an "install Antigravity CLI" hint.
- **Caching & persistence:** each refresh stores `{ts, providers[], hist}` — module-level mirror for instant hot-reload renders plus a CAS-guarded write to `<appHome>/data/ai-limits/status.json` (survives restarts; a stale-content rejection resyncs from disk). `hist[providerId]` keeps the last 16 primary-window percentages feeding the sparklines.
- **Overlay copy:** when opened as a dialog (`props().overlay`), it refreshes once on init instead of starting a poll loop, and Esc / Close / `overlay.close` dismiss it.

## Built from

- `mods/ai-limits/mod.json` — `place: "none"` (the mod only renders where a layout mounts its block) plus one palette entry titled "AI usage limits" running `mod.open {"name":"ai-limits"}` with English + Korean search words (`한도`, `구독`, `쿼터`, …).
- `mods/ai-limits/main.js` exporting `class AiLimits extends View` using `gpui-kit` (`View`, `div`), `gpui-base` (`h_flex`, `v_flex`) and `herdr` (`appHome`, `checking`, `closeOverlay`, `exec`, `home`, `openOverlay`, `props`, `readTextFile`, `settings`, `theme`, `window`, `writeTextFile`). Visual language mirrors the macmon sidebar template (header + sparkline metric rows + track bars + tone colors), reimplemented locally so the mod has no cross-mod dependencies.
- External tools, all optional per provider: Claude Code CLI (`claude`), Codex CLI (`codex` — only its stored credentials are read), Google Antigravity CLI (`agy`). Credential lookup uses macOS `security` and degrades to file-based discovery on other platforms; `curl` is used instead of `fetch` because custom headers (User-Agent / beta / account id) must be set explicitly.
- Layout placement: check the user's active layout (`herdr-app status`), and append `{ "id": "ai-limits", "type": "block", "content": { "mod": "ai-limits" }, "size": { "px": 196 }, "min": 84, "max": 360 }` to `sidebar-lists.children` (e.g. right after `agents`) in that personal layout. Only if the active layout is a shipped read-only layout (`main`, etc.), clone it first (`herdr-app do layout.clone '{"name":"main","as":"my-layout"}'`) before editing so other installed mods are not lost.

## Watch out

- **Privacy contract — keep it:** credentials are only ever used in memory to build request headers. Never persist, log, mirror to shared state or display an access token; never implement token refresh (write access) on the user's behalf. The disk cache holds percentages and reset times only.
- The Anthropic and OpenAI usage endpoints are **undocumented** and can change or disappear without notice; both were reverse-engineered from community prior art (claude-limits statusline scripts, steipete/CodexBar). If numbers stop appearing for everyone, suspect an endpoint/shape change first — the panel degrades to per-provider error text instead of crashing.
- Anthropic rate-limit-buckets by User-Agent: dropping the `claude-code/<version>` spoof causes persistent 429s. OpenAI's endpoint accepts the CLI's bearer token but tokens expire roughly hourly; the mod shows a hint rather than refreshing them.
- Antigravity quota reads require a **Google-account** sign-in; with a Gemini-API-key sign-in `agy usage` cannot return quotas (the panel links to AI Studio instead). `agy` must be ≥ v1.5.22 for `usage --json`.
- Keychain lookups (`security find-generic-password`) are macOS-only and can raise "item could not be found" (handled) or prompt when an item's ACL excludes the app — the mod treats any failure as "not found there" and moves on; it never forces a prompt loop.
- `init()` returns early under `checking()` so `herdr-app check` neither spawns curl/CLI probes nor starts poll loops; keep that guard.
- The block needs ≈150px+ height to show all three rows plus footer; below that the body scrolls (same behavior as macmon). Don't mount two copies of this mod in one layout — it would double every outbound request.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/ai-limits` exits `0`; `herdr-app status` reports `"errors": []`.
- With at least one provider signed in, the sidebar shows `AI limits` with per-provider rows: live used-percent + filled track for data-bearing providers, dim dash rows with correct state text otherwise; the badge/footer show the tightest window with its reset countdown.
- Sparklines grow each 60s poll and survive an app restart (values reappear from the disk cache).
- `↗` / panel click opens the dialog: per-provider sections with bars, guidance or error text matching each provider's actual state, and a working `Refresh now`.
- Signing out of a provider flips its row to the guidance state within one poll cycle; an expired Codex token shows the "run codex once" hint instead of numbers.