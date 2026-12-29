# herdr-ai-limits

AI coding-agent usage limits sidebar mod for [Herdr](https://herdr.dev) — **Claude Code, OpenAI Codex and Google Antigravity** quotas in one macmon-style chip (full-name rows with remaining-% gauges), plus a detail dialog.

![AI limits intro card](preview.png)

*The image above is the intro card — headline, feature pills and a sample-data mock — and the preview the Herdr gallery shows. The figures in the preview are sample data, not real usage.*

## What you see

- **Sidebar panel (`196px` tall, `min: 84`, `max: 360`):**
  - **Header:** `AI limits` title + two controls: refresh now (`⟳`) and pop-out detail dialog (`↗`). The title tooltip lists the providers currently being tracked (`Claude Code / Codex / Antigravity`) plus the 5 min poll interval.
  - **Metric rows (full names):** muted provider label plus a small plan pill when the provider reports one (e.g. `Pro`), right-aligned **remaining** percent in the macmon severity tone (provider base color, amber at ≥75% used, red at ≥90% used), and a thin right-anchored gauge below that shrinks toward the right edge as the window is consumed. An amber dot next to the percent means the tightest limit runs out before its reset at the current pace (the row tooltip says when); while the provider is being read the row shows a small spinner instead. Providers without numbers render a dim dash row — hover for the state text (`API-key mode`, `Not signed in`, CLI missing, error).
  - **Footer:** `last check <HH:mm:ss>` — absolute local time of the last successful fetch (hover for relative age). No aggregate badge or countdown; reset times live in the detail dialog. A paused provider gets no row at all — no dim "paused" placeholder.
- **Detail dialog (`500×540`):** header, then one section per provider — each section header carries the provider name plus a plan pill and an `On`/`Off` switch — with a status line (subscription plan / API-key mode / not signed in), remaining-% bars per quota window with reset countdowns, an amber dot (the chip's warning marker) on a window that runs out early at its pace, `refills 22:40` in place of an empty window's bar, sign-in guidance when a provider has no data, and a `Refresh now` button — its result lands in the sidebar chip immediately too (refreshes broadcast through the shared store). Opening the dialog re-fetches only when the cached snapshot is older than one poll interval.

## Data sources & privacy

| Provider | Usage data comes from | Credentials discovered from (read-only) |
|---|---|---|
| Claude Code | undocumented `GET api.anthropic.com/api/oauth/usage` (requires a `claude-code` User-Agent; other UAs get rate-limited) | `~/.claude/.credentials.json` or macOS Keychain (`Claude Code-credentials`, `Claude Code`) |
| Codex | undocumented `GET chatgpt.com/backend-api/wham/usage` | `~/.codex/auth.json` or macOS Keychain (`Codex Auth`) |
| Antigravity | official `agy usage --json` CLI (v1.5.22+), found at `~/.local/bin/agy` (macOS/Linux) or `%LOCALAPPDATA%\agy\bin\agy.exe` (Windows) | Google account sign-in via `agy login` |

- **Read-only by design:** credentials are used in memory only to fetch quota numbers — never written to disk, shared state, logs or anywhere else. Provider on/off flags are plain booleans stored next to the status snapshot; they never carry token material. The mod never refreshes tokens itself; an expired Codex token shows a "run codex once" hint instead.
- Polls every 5 min while the window is visible; all providers fetched concurrently with per-provider failure isolation. The latest status snapshot (percentages + reset times only) is cached under Herdr's app-data directory and survives restarts/hot reloads. Only **tracked** providers are polled — a switched-off one is not contacted at all.
- No analytics or telemetry — outbound requests go only to the Anthropic / OpenAI endpoints above plus whatever the local `agy` CLI does internally.

## Prerequisites (each provider optional)

The mod renders whatever is signed in; providers without credentials show a guidance row instead of numbers.

- **Claude Code** — installed and signed in with your claude.ai subscription (`claude auth login`). An API-key-only setup shows "API key mode" (pay-per-token, no subscription limits exist).
- **Codex** — Codex CLI installed and signed in via `codex login` (ChatGPT plan).
- **Antigravity** — `agy` v1.5.22+ signed in with a Google account (`agy login`). On Windows the official installer (`irm https://antigravity.google/cli/install.ps1 | iex`) puts it at `%LOCALAPPDATA%\agy\bin\agy.exe`, which the mod checks directly (the installer's PATH entry may not resolve inside the app). Gemini-API-key sign-ins cannot read quotas; the panel points you to AI Studio instead.

## Quick Install (via Herdr Agent)

Ask your agent inside Herdr:

> Read `~/.config/herdr-app/AGENTS.md`, then install `https://github.com/JeongSoonMin/herdr-ai-limits` using its `RECIPE.md`.

Or paste the link into Herdr's mod manager: `herdr.dev/mods/JeongSoonMin/ai-limits` (GitHub URLs work too).

## Manual Installation

1. Copy `mods/ai-limits/` into `~/.config/herdr-app/mods/ai-limits/`.
2. Check your active layout (`herdr-app status`). If you already use a personal layout, edit it directly in step 3. Only if you are on a shipped read-only layout (`main`, etc.), clone it once first (Herdr overwrites shipped layouts on start):
   ```sh
   herdr-app do layout.clone '{"name":"main","as":"my-layout"}'
   ```
3. In your active personal layout file, append the `ai-limits` block inside `sidebar-lists` (`children`) — e.g. right after `agents`:
   ```json
   {
     "id": "ai-limits",
     "type": "block",
     "content": {
       "mod": "ai-limits"
     },
     "size": {
       "px": 196
     },
     "min": 84,
     "max": 360
   }
   ```
4. Verify:
   ```sh
   herdr-app check ~/.config/herdr-app/mods/ai-limits
   ```

## Features

- **macmon-style sidebar widget:** full-name provider rows with tone-colored remaining % over thin gauges that fill by remaining; responsive width tracking (`on_size_change`); header keeps ⟳ refresh / ↗ detail buttons
- **Detail dialog** (`↗` button in the panel header, or via the palette) with per-provider sections, reset countdowns in local time, sign-in guidance and manual `Refresh now`. The panel body itself is not clickable — only the two header buttons (⟳ refresh / ↗ detail) respond to clicks; the section-header `On`/`Off` switches are their own buttons.
- **Per-provider tracking switch** — every provider can be paused or resumed from the `On`/`Off` switch in its section header (always in the same place, next to the name). Pausing drops its row from the sidebar, stops its lookups (no request, no `agy` run, no keychain probe) and removes its numbers from the snapshot; resuming refetches that provider immediately. The paused section keeps its header (with a paused note and no bars) so the switch stays reachable.
- **Command palette entry** — "AI usage limits" (searchable with Korean keywords too: 한도/구독/쿼터)
- **Restart-proof cache** — status snapshot mirrored to disk; stale numbers are marked after 10 minutes without a successful poll
- **Failure tolerant** — a poll that returns no numbers keeps the provider's last known reading for up to 30 minutes and marks it stale (dimmed row, `Last known values` note in the dialog); while a provider is being read its row shows a small spinner (chip and dialog section header)
- Graceful degradation per provider: not signed in / API-key mode / CLI missing / endpoint errors each get their own state and hint text

### Tracking a provider

Switches are stored as booleans in `data/ai-limits/prefs.json` (`{"claude":true,"codex":false,"antigravity":true}`) under the app-data home and mirrored through Herdr's shared store, so flipping one updates the sidebar copy at once (and the choice outlives a restart). Only booleans are ever read back — a missing, partial or malformed value falls back to "on" per provider instead of muting one. A paused provider keeps its section header (with a one-line "paused" explanation and no bars), so turning it back on is one click and its numbers are refetched immediately rather than resurrected from the cache.

## Credits & License

- Sidebar design language follows the `herdr-macmon` template (header + sparkline metric rows + tone colors).
- The plan pill and early-run-out warning vocabulary are referenced from Delemangi's **Sandglass** mod and reimplemented locally in this mod's own copy — no code or wording copied; severity tones follow the macmon template.
- The Anthropic and OpenAI usage endpoints are undocumented and may change without notice; Antigravity uses Google's official CLI output.
- Licensed under the [MIT License](LICENSE).