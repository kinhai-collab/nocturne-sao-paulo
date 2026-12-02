# Set up Enkai sign-in on iPhone

The SI/BE slice contains the app and backend code. Nothing has been deployed.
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
7. Put that ID in `googleIosClientId` in `native/ios-config.js` and rebuild the
   app assets. Leave the website's Google client ID unchanged.
8. Together with a later, Kin-approved backend deployment, set the Supabase
   function secret **GOOGLE_IOS_CLIENT_ID** to the exact same ID. In the
   Supabase project dashboard, open **Edge Functions → Secrets** (check in the
   console for the current label). This slice does not set it or deploy anything.
9. Check the OAuth consent screen's publishing status and test-user list in the
   console. Add Kin as a test user if required by that project's configuration.

The app/backend derive the Google return address automatically:
`com.googleusercontent.apps.<client ID without .apps.googleusercontent.com>:/oauth2redirect`.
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

Kin must approve deploying the updated **meal-planner** Supabase Edge Function,
including its shared native-auth module and matching `GOOGLE_IOS_CLIENT_ID`
setting. That deployment enables the native origin and code-exchange action.
No database migration is needed. No backend or provider setting was changed
while implementing this slice.

On a Mac/CI with dependencies available: install the packages, build the public
assets, generate the iOS project using Swift Package Manager, run
`npm run ios:configure`, then `npx cap sync ios`. The local `@enkai/auth-plugin`
package is included by sync. Only the invitation scheme `enkai` is registered
by the configuration script. Swift compilation and the unsigned simulator build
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

Invite links still open the website, and calendar connection still returns there;
app return handling is LK, outside this slice. Apple branding/privacy/account
deletion and release readiness remain AP/DA/RL work before family testing.
