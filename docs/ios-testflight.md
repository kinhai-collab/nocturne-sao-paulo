# Enkai iOS / TestFlight readiness — December 2026

## Implemented locally

This branch extends the reproducible Capacitor 8 iOS container around Enkai's existing
HTML/CSS/JavaScript frontend. It leaves deployed GitHub Pages, Supabase, Google Places,
calendar APIs, billing, and the production OAuth registrations unchanged.

The iOS shell now uses a local Capacitor plugin to present Apple's system
sign-in sheet (ASWebAuthenticationSession) for Google and Microsoft authorization
code + PKCE. The native app sends the code to Enkai's backend and receives an
Enkai session; provider tokens stay on the backend. The website keeps its
existing browser sign-in. Native sign-in needs provider registrations and a
later approved backend deployment before it works on an iPhone. See
[iPhone sign-in setup](ios-native-signin-setup.md).

LK1–LK4 are implemented locally. Shared dinners use public HTTPS invitation
links. Signed-out guests in iOS Safari can open the invited dinner in an
installed Enkai Beta from the planner. Connecting a calendar
returns the guest to the dinner or Settings where they started, in the app or
on the website. The changes await deployment approval and a real-iPhone test.

- Web: https://kinhai-collab.github.io/nocturne-sao-paulo/planner.html
- Slice 3 adds account deletion to the planner and skips calendar sync for dinners whose host deleted their account.
- Invitation previews use the existing Vercel endpoint and show the removed-host note.
- Provisional bundle ID: com.kinhai.enkai.beta (confirm before App Store record)
- Native webDir: www/ (generated; excluded from Git)
- Native iOS project: ios/ (generated with Capacitor + Swift Package Manager)

## Build on a Mac

Prerequisites: Node 22+, current npm, macOS, Xcode 26+, Xcode command-line tools.

1. Clone the repository and check out the iOS feature branch.
2. Run: npm install --no-audit --no-fund
3. Run: npm run ios:assets
4. Run: npm run ios:check
5. Run `npm run ios:init` to create an unsigned iOS project and register the
   `enkai` custom URL scheme.
6. Run: npm run ios:open, then build and run on an iOS Simulator.
7. After frontend changes: npm run ios:sync, then build again.

This generated application can be compiled without Apple Developer signing.
The GitHub Actions macOS job tests an unsigned Simulator build and uploads
the generated project as a temporary CI artifact. It does **not** generate
a signed distributable IPA or upload anything to App Store Connect.

## Mandatory blockers before a useful family TestFlight

### SI/BE: implemented; setup and device verification remain

- Built: common sign-in panel, Google/Microsoft system-sheet PKCE, native code
  exchange, Enkai session persistence/restoration/sign-out, account linking,
  friendly errors, exact website/native CORS allowlist and separate audiences.
- On both the website and the app, `api()` clears the current session on a
  401 only if the request used that session's token. A delayed 401 from a
  previous sign-in leaves the newer session active.
- Register the Google iOS client and Microsoft iOS/macOS platform, fill the
  public Google ID in native/ios-config.js, and set GOOGLE_IOS_CLIENT_ID with
  the later approved meal-planner deployment. Follow the
  [click-by-click setup guide](ios-native-signin-setup.md).
- Compile the Swift plugin on a Mac and verify both providers, linking,
  cancellation, session restoration and sign-out on Kin's real iPhone.
- No deployment, provider configuration, database migration or release is
  included in this slice.

### LK1–LK4 invitation links and calendar return

- Share or copy the public HTTPS invitation for Messages, WhatsApp or email.
  Valid short links immediately forward to the planner in every browser.
  Only the signed-out planner invitation in iOS Safari offers
  **Have Enkai Beta? Open in the app**.
  The manual app action uses `enkai://invite?code=<22-character invitation code>`.
  Enkai accepts only its supported invitation formats and passes the invitation
  code into the planner. Signed-out guests can finish signing in on the phone.
- An app-started calendar connection uses the existing HTTPS provider callback.
  After verifying the stored OAuth state, the callback returns to the app with
  the result, theme and destination. An expired or rejected `app.` state sends
  a generic failure back to the app so the sheet can close. Calendar credentials
  stay out of return links. Website-started connections return to the web planner.
- Kin must approve deployment of both `meal-planner` and `calendar-callback`.
  LK requires no database migration or new calendar-provider registration.
  The [real-iPhone checklist](ios-native-signin-setup.md#test-invitations-and-calendar-return-on-kins-iphone)
  covers installed and browser-only use, app launches, consent and cancellation.

### AP1–AP5 · App presentation and privacy

The native bundle keeps the compact dashboard and applies safe-area padding in portrait and landscape. Editing dialogs follow the visible keyboard area. The packaged pages permit only local scripts. Discover opens the bundled São Paulo guide, and the separate public restaurant poll opens on the website for sign-in and results. Find a time uses the same bundled preference parser as the website. Kin should check the header, dock, dinner actions, notices and Delete confirmation with the keyboard open on a real iPhone.

The Xcode setup installs the candidate icon and launch art, the App target privacy manifest, the display name **Enkai Beta** and the export-compliance setting. The simulator workflow checks the built bundle. Kin’s artwork approval, the first Mac build and a real-device check remain pending. Review the [candidate artwork](../native/ios-art/README.md) and [App Store Connect privacy answers](ios-app-store-privacy.md). Sign in with Apple remains a separate family-testing decision.

### DA1–DA8 · Delete my account

On the website or iPhone, open **Settings → Account → Delete my account**, type **DELETE** and confirm. This removes the planner account across linked Google and Microsoft identities, revokes its Enkai sessions on every device, and clears its local drafts and place-list copies on the device performing deletion. The migration is local. Apply it before releasing the planner changes.

Kin chose to retain hosted dinners. Their owner becomes a separate random, non-loginable ID for each dinner. The host label becomes **Your host**. Attendees can still open the dinner without a host profile. Enkai disables host management and calendar synchronization for these dinners.

**Three PM defaults Kin may change**

1. Preserve a departing guest’s previous answers under a fresh anonymous ID for each dinner. Keep the answer within the ordinary scheduling retention rules and remove its identity and display name. The response rewrite lives in `meal_delete_account`.
2. Display **The host has removed the app.** on the dinner detail and invitation landing. The same wording appears in the link preview.
3. Leave guest voting and RSVPs open on retained dinners under the usual dinner-stage rules. Host tools stay locked, including date/place changes, cancellation, guest management and Find a time.

**Known sign-in limitation.** A Google or Microsoft ID token issued before deletion can still sign in until it expires, typically after about one hour. It starts a fresh, empty planner account. The old sessions stay invalid and the returning person regains no memberships or host controls.

Existing events stay in the organizer’s Google or Microsoft calendar. Enkai discards stored refresh credentials, pending OAuth states and hosted dinner sync jobs. The user can separately withdraw calendar access in their provider account settings.

**Account deletion table effects**

| Tables | Effect |
| --- | --- |
| `meal_microsoft_links`, `meal_remembered_sessions` | Remove the link and every saved session belonging to either provider identity. |
| `meal_calendar_profiles`, `meal_calendar_connections`, `meal_calendar_oauth_states` | Delete stored email addresses and preferences, encrypted credentials and pending authorization states for both identities. |
| `meal_calendar_events`, `meal_calendar_replies`, `meal_calendar_jobs` | Remove organizer event mappings, the person’s reply records, and hosted dinner sync state and jobs. Other hosts’ dinner-wide jobs continue for their guests. |
| `meal_plans` | Give each hosted dinner a random owner ID, set `hostRemoved`, replace the host name with **Your host**, clear the private roster and disable calendar sync. On joined dinners, remove roster entries matching the person’s account IDs, calendar emails or membership name, and legacy responses keyed to the person. Keep a roster name if another member of that dinner shares it. |
| `meal_plan_members` | Remove memberships under both identities. On each joined dinner with a response, retain one anonymous set of time choices, restaurant choices and RSVP, without a display name. Other guests keep their memberships and responses. |
| `meal_restaurant_suggestions`, `meal_diet_profiles` | Remove the person’s suggestion records and dietary profile. Existing restaurant options remain on the dinner. |
| `meal_place_lists`, `meal_place_list_items`, `meal_place_list_imports` | Delete owned lists, their contents and import receipts. |
| `dinner_connections`, `dinner_connection_events`, `dinner_connection_suggestions`, `dinner_suggestion_optouts` | Erase friendships involving the account, their history and suggestions, and the person’s opt-out. |
| `saved_groups`, `saved_group_members`, `saved_group_exclusions`, `saved_group_shares` | Delete owned groups and their associated rows, plus the person’s memberships, exclusions and grants in other groups. |
| `dinner_blocks`, `dinner_invitation_targets`, `dinner_social_limits` | Delete blocks and directed invitation records involving the person and their account quota records. Dinner invitation links stay valid. |
| `dinner_abuse_reports` | Delete reports filed by or about the account. Free-text evidence can identify the person even after an ID is removed. |
| `dinner_notifications` | Remove the person’s notifications and scrub identifying host names from other guests’ stored dinner notifications. |
| `meal_agent_preferences`, `meal_agent_tries`, `meal_agent_results` | Remove the host’s Find a time preferences, private conversation history and computed results. |
| `dining_ballots` (separate São Paulo poll) | Planner account deletion leaves each ballot, including its voter identity and choices, untouched. Whether to offer deletion for this poll is an open item for Kin. |

Account-independent quota and challenge tables and the separate MDM schema are outside Enkai account deletion. The migration and tests detail the exact data changes. [Account deletion migration](../supabase/migrations/20261202100001_account_deletion.sql) · [SQL acceptance tests](../tests/account-deletion.sql)

**Slice 3 files**

- Native build and art — `package.json`, `.github/workflows/ios-foundation.yml`, `scripts/build-ios.mjs`, `scripts/configure-ios.mjs`, `scripts/make-ios-art.py`, `native/ios-layout.css`, `native/ios-layout.js`, `native/ios-art/{AppIcon-1024.png,Splash-2732.png,README.md}`, `native/ios-privacy/PrivacyInfo.xcprivacy`.
- Planner, guides and invitations — `app.js`, `guide-navigation.js`, `dinner-state.js`, `planner.js`, `planner.css`, `planner-mobile.js`, `planner-calendar.js`, `planner-social.js`, `preview-service/core.mjs`, `privacy.html`.
- Backend — `supabase/migrations/20261202100001_account_deletion.sql`, `supabase/functions/meal-planner/index.ts` and `supabase/functions/_shared/calendar.ts`.
- Documentation — this readiness guide, `docs/ios-native-signin-setup.md` and `docs/ios-app-store-privacy.md`.
- Tests — `tests/account-deletion.sql`, `tests/account-deletion-ui.test.cjs` and `tests/social.test.ts` cover planner deletion and retained dinners. The iOS packaging and resource checks are in `tests/ios-foundation.test.cjs` and `tests/native-ios-resources.test.cjs`.

### RL: Apple setup and TestFlight release

- **App identity.** Enkai's App Store Connect Apple ID is `6843089976` for the Enkai Beta record (`com.kinhai.enkai.beta`) under team `SDJ9ABWBH3`. The `enkai-ios-testflight` workflow sets `ENKAI_APP_STORE_APPLE_ID: "6843089976"` in yaml `vars`. Stop for a team mismatch or Mira's Apple ID (`6837398055`).
- **Signing preflight.** Start `enkai-ios-signing-preflight` manually in Enkai's Codemagic UI with `ENKAI_ENABLE_SIGNED_PREFLIGHT=true` to produce a signed IPA artifact. Both workflows have no automatic triggers. The preflight workflow does not include `ENKAI_ENABLE_TESTFLIGHT_UPLOAD` or `ENKAI_APP_STORE_APPLE_ID`. Do not set these variables on Mira.
- **First upload.** In Enkai's App Store Connect record, create the internal TestFlight group **Enkai Kin** and add only Kin. **Kin Lab Internal** belongs to Mira. Kin authorized the first TestFlight upload in her own words at 3:08 AM PT on 4 December 2026 and again the same day, so `enkai-ios-testflight` sets `ENKAI_ENABLE_TESTFLIGHT_UPLOAD: "true"` in yaml `vars`, which satisfies the upload gate. Codemagic variable groups require a paid team plan and are not used. Start the workflow from Enkai's Codemagic UI. It uses Enkai's latest TestFlight build number plus one, with zero as the fallback before incrementing. `ENKAI_APPLE_TEAM_ID` stays in yaml as `SDJ9ABWBH3`.
- **Verify access.** The Kin-only build uses `--custom-export-options='{"testFlightInternalTestingOnly": true}'` to keep it out of external beta review. The workflow submits to TestFlight (`submit_to_testflight: true`) but does not set `beta_groups`, because Codemagic cannot add a build to an internal group created without automatic distribution. After Apple processes each build, Kin adds it to **Enkai Kin** by hand in App Store Connect. The group can later be recreated with automatic distribution if API assignment is wanted. Verify that Kin can install the build.
- **Family or external testing.** Complete the device checks and beta-review/support details, remove the internal-only export flag, and build a new IPA for the later approved external release. [Codemagic signing and TestFlight steps](enkai-codemagic-signing.md)

## Real-iPhone TestFlight acceptance test

1. Native Google login and secure session restoration/logout work.
2. Native Microsoft login works or scope is explicitly documented and tested.
3. Native backend-origin requests are authorized without weakening CORS.
4. Two iPhones can create, join and vote on the same meal safely.
5. Verify that individual availability stays private, the organizer sees anonymous restaurant totals, and a finalized dinner shows the names of people who chose Going. On a retained dinner, verify the removed-host note and guest voting or RSVP for its stage.
6. Group restaurant discovery uses live Google Places; suggestions do not
   falsely claim availability or reservations.
7. Calendar connection/RSVP, time-zone, rescheduling and cancellation work.
8. Invitation links and the no-install browser fallback work in messaging apps.
9. Accessibility, offline errors, keyboard, Safe Area and privacy pass.
10. Signed build is uploaded to App Store Connect and appears in TestFlight.

## Explicitly not yet verified

Developer account availability, signing, Swift compilation, real iOS device
behavior, live Google/Microsoft registration and sign-in, deployed backend
origin changes, native invite/calendar returns, App Store Connect submission,
or any signed TestFlight build. Local offline checks do not establish these.
