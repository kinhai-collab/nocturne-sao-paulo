# Set up Enkai sign-in on iPhone

Native sign-in (SI/BE), invitations and calendar returns (LK1–LK4) are
implemented locally. Deployment and real-iPhone verification are pending.
Google and Microsoft each need an iPhone registration before real-device testing.
These IDs are public identifiers, not passwords. Never copy provider tokens,
authorization codes, or the PKCE verifier into a document, screenshot, or log.

## Google: create the iOS client

1. Sign in to Google Cloud Console with access to Enkai's existing sign-in project.
2. Use the project picker at the top. Select the project that owns web client
   `701098268942-l2sf5ldelqt3b4q1jro8cppv18bcvdlq.apps.googleusercontent.com`.
   In **APIs & Services → Credentials**, check that this web client is listed.
   Some console versions use **Google Auth Platform → Clients**; check in the console.
3. Choose **Create credentials → OAuth client ID** (or **Create client**).
4. Set **Application type** to **iOS**. Give it a name such as “Enkai Beta iPhone”.
5. Set **Bundle ID** to `com.kinhai.enkai.beta`. If a Team ID or App Store ID
   is requested, check in the console which fields are optional and use Enkai's
   actual Apple registration. Do not substitute Mira's app record.
6. Choose **Create**, then copy the new **Client ID** ending in
   `.apps.googleusercontent.com`.
7. Done on Dec 2, 2026: `googleIosClientId` in `native/ios-config.js` is
   `319988943461-aipkjr4r6cspv3fh229vjp6ib9tktmno.apps.googleusercontent.com`
   (bundle ID `com.kinhai.enkai.beta`, team `SDJ9ABWBH3`). This is a public
   identifier, not a secret. Leave the website's Google client ID unchanged.
8. Together with a later, Kin-approved backend deployment, set the Supabase
   function secret **GOOGLE_IOS_CLIENT_ID** to that exact same ID. In the
   Supabase project dashboard, open **Edge Functions → Secrets** (check in the
   console for the current label). Do not set it or deploy until Kin approves.
9. This iOS client lives in a different Google Cloud project (number
   `319988943461`) from the website client (`701098268942-...`). The backend
   accepts both: website tokens must still match the website client, and app
   tokens must match this iOS client. OpenID `sub` is the Google account's
   stable ID, so the same person should see the same Enkai data in both.
   OAuth consent, publishing status and test users are per project, so finish
   the consent screen in project `319988943461` (not only the website project):
   - APIs & Services → **OAuth consent screen** (or Google Auth Platform →
     Branding / Audience). Set the app name (Enkai Beta), a support email and
     a developer contact.
   - If **Publishing status** is Testing, add Kin's Google account as a test
     user, and later each family tester, or users outside that list will be
     blocked. openid/email/profile are non-sensitive scopes; verification is
     usually not required while the app stays in testing.
   - Do **not** enable the Google Calendar API or add calendar scopes on this
     iOS client. Calendar connection still uses the existing calendar OAuth
     client and `calendar-callback`.

The app/backend derive the Google return address automatically:
`com.googleusercontent.apps.319988943461-aipkjr4r6cspv3fh229vjp6ib9tktmno:/oauth2redirect`.
No client secret is used. No Google callback URL type is added to Info.plist;
the system authentication session handles its callback scheme.

## Microsoft: add the iPhone platform

1. Sign in to Microsoft Entra admin center or the Azure portal with permission
   to edit Enkai's application registration.
2. Open **Microsoft Entra ID → App registrations → All applications**.
   Search for application/client ID `f3b49437-bb05-4ea3-a4cb-9925ea767320`.
3. Open it and choose **Authentication → Add a platform → iOS / macOS**.
   The newer Authentication screen may place platform configuration under
   another tab; check in the console.
4. Enter **Bundle ID** `com.kinhai.enkai.beta` and choose **Configure**.
5. Confirm the resulting redirect URI is exactly
   `msauth.com.kinhai.enkai.beta://auth`. Check in the console if its generated
   value differs; resolve that before testing. Keep the website redirect.
6. In the registration's supported account types (on **Authentication** or
   **Manifest**, check in the console), confirm personal Microsoft accounts
   are still included. The app uses the **consumers** authority for Outlook,
   Hotmail and other personal Microsoft accounts.
7. Save any changes. No client secret is added to the iPhone app.

## Later deployment and build

Kin must approve deploying both Supabase Edge Functions, **meal-planner** and
**calendar-callback**, with their shared modules. The former enables the native
origin, exchanges sign-in codes with the matching `GOOGLE_IOS_CLIENT_ID`
setting, and records where a calendar connection started. The latter verifies
the calendar state and returns the guest to that destination.

Google and Microsoft calendar consent still use the existing HTTPS redirect
at `<SUPABASE_URL>/functions/v1/calendar-callback`. The callback sends the
result back to the app through `enkai://calendar`. LK requires no additional
provider registration or database migration. The iPhone **sign-in**
registrations described above are still required.

On a Mac/CI with dependencies available: install the packages, build the public
assets, generate the iOS project using Swift Package Manager, run
`npm run ios:configure`, then `npx cap sync ios`. The local `@enkai/auth-plugin`
package is included by sync. The configuration script registers the `enkai`
scheme for invitations and the calendar authentication sheet uses it for returns.
Swift compilation and the unsigned simulator build
still need a Mac. Signed TestFlight distribution is the later RL slice.

## Test on Kin's iPhone

After the provider setup, approved backend deployment, and an approved signed build:

1. Install Enkai Beta through the approved TestFlight invitation. Open it and
   open sign-in. Confirm the same Google/Outlook choices, keep-signed-in option
   and Privacy link as the website.
2. Tap Google. Confirm Apple's system sign-in sheet opens, choose Kin's account,
   and return to the app. Check the same dinners and personal settings as on
   the website. Repeat with a personal Microsoft account after signing out.
3. Cancel each provider sheet. Confirm the panel stays usable with no error.
   Try again after cancelling. Check friendly messaging on a failed attempt.
4. Sign in with keep-signed-in selected, close and reopen the app, and confirm
   restoration. Sign out and confirm reopening stays signed out. Repeat without
   keep-signed-in; that session belongs only to the current app visit and has
   a backend maximum lifetime of one day.
5. From a Microsoft account's Account settings, choose **Link Google account**.
   Complete Microsoft then Google in the system sheets. Confirm the “Accounts
   linked” message and the same planner through both providers. Cancel the
   second sheet on another attempt and confirm the existing session stays intact.
6. Check the website's Google and Microsoft sign-in, remember, linking and
   sign-out again. Never include credentials in a bug report.

### Test invitations and calendar return on Kin's iPhone

Use a test dinner and an invitation from the matching web build. The website
must include **Open in the app** for the Messages handoff test.

1. **Website fallback.** On an iPhone without Enkai Beta, open the dinner's
   shared HTTPS link from Messages. Check that the invitation shows the right
   dinner and that you can join through the website. With the app installed,
   the same HTTPS link should still open the invitation page.
2. **Cold launch, signed out.** Sign out of the planner in Safari. Sign out
   of Enkai Beta and close it fully. Open the Messages link in Safari and let
   it forward to the planner. Tap **Open in the app**, sign in inside Enkai,
   and confirm it opens the invited dinner.
3. **Warm launch, signed in.** Leave the app in the background on another
   screen. In Safari's address bar, enter `enkai://invite?code=<22-character invitation code>`
   using the real code from the test invite. Tap **Go** and confirm **Open**
   if prompted. Check the app opens the same dinner. Repeat after closing
   the app with **Keep me signed in** selected.
4. **Calendar return.** From the dinner, connect a Google calendar. Complete
   consent in the system sheet. Check that it closes on the same dinner and
   theme with “Calendar connected.” From Settings, repeat with Outlook and
   check that the app returns to Settings. Start a connection again with a
   disconnected test calendar and cancel the sheet. Confirm the app shows
   “Calendar connection cancelled. You can still respond.” on the starting screen.
5. **Website calendar.** Start a connection from the dinner on the website
   and check the result appears on that dinner in the browser. Start from
   website Settings and cancel provider consent. Check that Settings shows
   the cancellation in the browser.
6. **Unsolicited return.** With no calendar connection in progress, enter
   `enkai://calendar?calendar=connected&view=settings&theme=supper-club`
   in Safari. Even if iOS brings Enkai forward, the app should ignore the
   link. Check that the screen, connection status and messages are unchanged.

For the candidate artwork, account deletion and remaining Mac, iPhone and release checks, see the [TestFlight readiness guide](ios-testflight.md).
