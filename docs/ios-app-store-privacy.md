# Enkai Beta App Store privacy answers

For the Enkai Beta app record (`com.kinhai.enkai.beta`), open **App Store Connect → My Apps → Enkai Beta → App Privacy**. These answers describe the iPhone planner and its backend as implemented in this branch. Kin can enter them when the Enkai record exists.

1. Set **Privacy Policy URL** to `https://kinhai-collab.github.io/nocturne-sao-paulo/privacy.html`. Confirm the published page includes the account-deletion section before submission.
2. For **Do you or your third-party partners collect data from this app?**, choose **Yes**.
3. Select the seven data types below. For **each** type, select **App Functionality** as its sole purpose, choose **Yes** for data linked to the user’s identity and **No** for data used for tracking. Leave the remaining data types and purposes unselected.

| Section | Data type | What Enkai keeps or processes for the account |
| --- | --- | --- |
| Contact Info | Name | Sign-in and guest display names used in the planner and invitations |
| Contact Info | Email Address | Verified account email and optional connected-calendar email used for sign-in and calendar invitations |
| Identifiers | User ID | Enkai, Google and Microsoft account identifiers used for sign-in, account linking and saved dinners |
| Contacts | Contacts | The user’s in-app friends, connections and private guest groups form a social graph. Enkai does not access the iPhone address book. |
| Health & Fitness | Health | Optional saved dietary allergy tags and notes that the guest consents to share with hosts of upcoming dinners |
| User Content | Other User Content | Dinner plans, submitted time answers and RSVPs, restaurant choices, account-saved place lists and notes, food preferences and private scheduling conversations |
| Other Data | Other Data Types | Optional calendar connection records, encrypted refresh credentials, provider event IDs and synchronization status used to operate explicit calendar actions |

**Tracking** is **No** across the app. Enkai has no tracking domains, advertising or analytics SDKs. The restaurant destination is entered by the user. Enkai does not collect the iPhone’s location. Google Places receives the entered city, food type and any permitted diet terms for restaurant search. Names, specific allergies and diet notes stay out of that query.

Optional calendar access reads free/busy intervals and the user’s own busy or response status. Enkai does not read provider event titles, descriptions, locations or other attendees. The conflict lookup runs for the requested operation and does not persist the provider’s busy intervals. Manually entered calendar blocks stay on the device. Calendar invitation creation and RSVP use separate, explicit actions. Account-linked collection above includes the connection and sync records these features keep. The privacy page describes calendar use, retention and deletion. [Enkai privacy page](../privacy.html)

## Optional restaurant suggestions and taste profile

These features are off unless enabled for the account. When available, Enkai ranks places from the dinner and the user’s private lists. Before any request to OpenAI, the app explains the transfer and asks for permission. **Not now** keeps suggestions available with Enkai’s standard explanations. The user can change their choice in Settings.

OpenAI can receive restaurant names, option sources, short facts supporting the ranking, the dinner destination and an optional one-line result such as “Fri 7 PM works for the group.” Enkai never sends calendar events, titles, locations of calendar events, attendees, availability intervals, access tokens, emails, phone numbers, contacts or diet notes to OpenAI. Responses are requested with storage disabled. Enkai keeps request metadata and caches explanations for reuse for up to seven days.

When the taste profile is available, learning starts on. The private account record includes interactions such as voting, suggesting, saving, responding to a dinner and dismissing a suggestion, with the relevant place, dinner and date. In **Settings → Your taste profile**, the user can inspect dated items, remove one, delete all or turn learning off. Deleting the account removes its taste history, learning setting, OpenAI permission, recommendation records and AI request metadata.

For a release that enables these features, account-linked restaurant interactions and their use for personalization should be reflected in the release’s App Privacy answers and privacy manifest.

## App privacy manifest

The App target includes Enkai’s own `PrivacyInfo.xcprivacy` as a bundle resource. It lists the seven types above with `NSPrivacyCollectedDataTypeLinked` true, tracking false and the sole purpose `NSPrivacyCollectedDataTypePurposeAppFunctionality`. `NSPrivacyTracking` is false and the tracking domains array is empty. [Enkai privacy manifest](../native/ios-privacy/PrivacyInfo.xcprivacy)

Enkai’s native sign-in plugin uses AuthenticationServices to open the system sign-in sheet. The first-party native code does not call the required-reason APIs for user defaults, file timestamps, system boot time, available disk space or active keyboards. Web Storage runs in WebKit. Enkai’s first-party `NSPrivacyAccessedAPITypes` array is empty. Capacitor Swift packages supply their own SDK manifests. On the release archive, use Xcode Organizer’s **Generate Privacy Report** to check the aggregated app and SDK declarations before entering the answers.

## Export compliance

For **Does your app use non-exempt encryption?**, choose **No**. If the form asks which encryption algorithms the app implements, select **None of the algorithms mentioned above** for this build. The app uses platform HTTPS/TLS and the system’s SHA-256 digest for PKCE. Calendar refresh-token encryption runs on the server. The built app’s Info.plist sets the Boolean `ITSAppUsesNonExemptEncryption` to `false`.
