# Enkai iOS / TestFlight readiness — November 2026

## Current state: native sign-in slice implemented (not deployed or released)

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

Invitation links still open the website through the existing browser handoff.
Native invite and calendar return handling belong to the next slice (LK).

- Web: https://kinhai-collab.github.io/nocturne-sao-paulo/planner.html
- Backend: meal-planner native sign-in/origin support implemented locally; not deployed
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
5. Run: npm run ios:init (creates an unsigned iOS project and registers the
   invitation-only enkai:// custom URL scheme).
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
- Register the Google iOS client and Microsoft iOS/macOS platform, fill the
  public Google ID in native/ios-config.js, and set GOOGLE_IOS_CLIENT_ID with
  the later approved meal-planner deployment. Follow the
  [click-by-click setup guide](ios-native-signin-setup.md).
- Compile the Swift plugin on a Mac and verify both providers, linking,
  cancellation, session restoration and sign-out on Kin's real iPhone.
- No deployment, provider configuration, database migration or release is
  included in this slice.

### LK: invitation links and calendar return (next slice)

- Keep the current website invitation behavior. The native shell currently
  accepts only known invitation destinations and hands them to the browser.
- Implement the approved enkai:// invitation flow plus website fallback,
  including cold start and sign-in before opening a dinner. Universal Links
  are deferred; they need suitable hostname-level hosting and Apple setup.
- Make an app-started calendar connection return to the app using bound state.
  Website-started connections must still return to the website. Never pass
  calendar credentials in links.
- Test WhatsApp, Messages, email, install/no-install and cold-start cases.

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
