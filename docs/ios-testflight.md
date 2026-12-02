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
- Backend changes are local to `meal-planner`, `calendar-callback` and their shared modules.
- Invitation previews: existing Vercel endpoint, unchanged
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

### AP: app presentation and Apple requirements

- Verify iPhone notch, home bar, keyboard, accessibility and offline errors.
- Add Enkai's icon and launch screen; confirm app name ?Enkai Beta?.
- Review app privacy details and the privacy manifest: free/busy only, no
  tracking or analytics. Audit bundled restaurant-photo distribution rights.
- Decide Sign in with Apple before family testing; add it if Apple requires it.

### DA: delete my account (separate approved scope)

- Add confirmed account deletion to app and website settings and document it
  in Privacy. Apply the approved data-removal and hosted-dinner rules without
  exposing other people's availability, answers, attendance or counts.
- Resolve the remaining guest-answer and deleted-host interaction decisions.

### RL: Apple setup and TestFlight release

- Create Enkai's own App Store Connect record and signing profile for
  com.kinhai.enkai.beta under the approved Apple team. Keep Mira's app separate.
- Configure the separate Enkai Codemagic job and TestFlight tester group.
- Prepare beta-review/support details. Build and upload only after Kin approves.
- Kin tests first; friends/family follow the approved release sequence.

## Real-iPhone TestFlight acceptance test

1. Native Google login and secure session restoration/logout work.
2. Native Microsoft login works or scope is explicitly documented and tested.
3. Native backend-origin requests are authorized without weakening CORS.
4. Two iPhones can create, join and vote on the same meal safely.
5. Planning and agreed times work without revealing anyone else’s availability, attendance, answers or counts.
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
