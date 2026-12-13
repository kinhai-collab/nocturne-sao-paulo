# Enkai requirements QA suite

Browser QA that checks the live app against the requirements docs, using made-up (stubbed) server data. It never talks to the live database: every server call is answered inside the test, so nothing is written anywhere live.

Baseline: main `8184276` (identical to the live website on Dec 12, 2026). Result: 59 browser checks, all passed. Full report: `_pm\qa\qa-report-2026-12-12.md` on Kin's PC (outside this repo). The Dec 12 results and screenshots are kept there too.

## What's in this folder

| File | What it is |
|---|---|
| `qa.mjs` | The suite. Starts a small local web server for the app, opens it in Chrome at iPhone size (390x844), and runs the checks. |
| `fixtures/yu-richmond-photo-1.webp` | Stand-in restaurant photo served in place of Google photos. Used only if the app folder has no copy. |
| `out/` | Created on each run: screenshots (`*.png`), `results.json` (pass/fail per check) and `saved-copy-sample.json`. |

The suite's stub data is written inside `qa.mjs` itself: 6 dinners (host and guest, a dinner in São Paulo, a potluck at home, a dinner with no time or restaurant), planted private values (email-like name, bio, diet, vote note, invite code, photo link) to check the saved copy, calendar states (no conflicts, conflict, sync delayed, not connected), and a pending invitation for the Decline check.

## How to re-run

Needs Node 22+, `playwright-core` and an installed Google Chrome (or Edge).

1. Install `playwright-core` once, outside the app repo so the repo isn't changed, for example:
   ```
   mkdir C:\Users\kinha\enkai-qa-tools
   cd C:\Users\kinha\enkai-qa-tools
   npm install playwright-core
   ```
   Then point Node at it: `set NODE_PATH=C:\Users\kinha\enkai-qa-tools\node_modules` (Command Prompt) or `$env:NODE_PATH="C:\Users\kinha\enkai-qa-tools\node_modules"` (PowerShell). Or install it into the repo without saving it: `npm install --no-save playwright-core` from the repo root (node_modules is git-ignored).
2. Run it from `app\tests\qa\`:
   ```
   node qa.mjs
   ```
   It finds the app folder itself (the repo root). From the repo root, `npm run qa` runs the same thing.
3. Read the last line, e.g. `DONE 59 checks, 59 passed, 0 failed/errors`, and `out\results.json`. The exit code is 0 only if every check passed.

Options (environment variables): `QA_SITE` = app folder to test, `QA_OUT` = where to write results, `QA_CHROME` = path to a browser, `QA_CHANNEL=msedge` = use Edge, `ONLY=host,guest` = run only some scenarios.

The existing unit tests are separate: in `app\`, run `node --test tests/*.test.cjs`. On Dec 12, 2026 that gave 321 pass, 5 skipped, 1 known failure (`group-finder.browser.test.cjs`).

## What it covers

- **Dinner redesign:** Next Up photo card order and photo fallback; later-dinner rows (thumbnail, descriptor, cuisine stripe, no "undefined"); dinner page date as largest text; who/when/where above the fold; host actions (Share invitation, Cancel dinner with confirm); guest controls; Find a time only without a time; calendar chip (ok, conflict, sync problem, not connected); background refresh every 30 s while open and stopping when closed; share sheet (Text message + WhatsApp only, iPhone and Android text links).
- **Instant dashboard:** saved copy privacy, per-session key, device vs tab storage, instant open with "Updating…", tap while stale, 7-day expiry, cleared on sign-out and 401, nothing saved when signed out.
- **Speed fix:** startup calls in parallel, skeleton loading rows, photo remembered on second open, single Next Up prefetch, small logo, preconnect.
- **Dashboard refresh:** no Refresh button, pull-to-refresh, refresh on return throttled to 60 s.
- **My Circle:** bottom bar tabs, `?tab=circle` and old `?tab=saved` links, Decline with confirm step.
- **Profile:** Gravatar off by default, bio sharing off by default.

## Known gaps

- Nothing has been tested on a real iPhone: VoiceOver, the bottom bar above the home indicator, refresh when the iPhone app resumes, and real-world speed.
- Real Google/Microsoft sign-in and real live data are not used; all data is stubbed.
- 5 existing tests are skipped on the PC because the test browser (Playwright) and test database (PGlite) tools aren't installed: two dinner-page browser tests, the photo-upload browser test, and the database tests (including server-side Decline).
- The 13 server-side `.test.ts` files (need Deno) were not run.
- Not walked through on screen (their automated tests pass): cancelled-dinner layout, offline "Showing saved dinners" note, stay-signed-in defaults.
- Robustness note: the no-time dinner page failed to open when stub data left out an internal list (`myVote.times`). The real server is expected to always send it.
