# Enkai Codemagic signing and internal TestFlight

Both workflows in [codemagic.yaml](../codemagic.yaml) are manual. Select the
workflow in **Enkai's own Codemagic app** and start it from the Codemagic UI.
Neither workflow has an automatic trigger. Kin must explicitly approve the
first TestFlight upload before anyone starts the upload workflow.

## Mira reference supplied by the account owner

- Apple Developer Team ID: SDJ9ABWBH3
- Mira bundle ID: com.miracopilot.mira.lab
- Mira App Store Connect Apple app ID: 6837398055 (**Mira only; do not use for Enkai**)
- Mira CI method: Xcode Automatic signing with an App Store profile selected by Codemagic before exporting an IPA
- Codemagic team integration alias: mira-lab-apple (App Manager API access)
- Mira TestFlight group: Kin Lab Internal (**Mira group; Enkai tester membership not established**)
- Mira manually initiated release workflow: kin-lab-testflight (**do not trigger this to release Enkai**)
- Mira capability: Sign in with Apple enabled (**does not enable this capability for Enkai**)

Kin supplied these identifiers. Access to the Apple and Codemagic accounts
still needs verification. No private keys or signing identities have been
read or moved.

## Enkai application identity

- Proposed distinct bundle ID: com.kinhai.enkai.beta
- Apple Team ID to use after portal verification: SDJ9ABWBH3
- Enkai App Store Connect Apple app ID: 6843089976
- Enkai provisioning profile: `enkai_beta_app_store` in Codemagic (certificate `mira_kin_lab_distribution`)
- Enkai Sign in with Apple capability: **NOT ENABLED / NOT VERIFIED**
- Enkai native Google/Microsoft login: **IMPLEMENTED LOCALLY / DEVICE TEST PENDING**
- Enkai signed TestFlight build: **NOT UPLOADED**

## Prepare Enkai signing

1. Under Apple Developer team `SDJ9ABWBH3`, confirm availability and register
   the explicit App ID for `com.kinhai.enkai.beta`. Create an App Store
   distribution profile for that bundle ID using an Apple Distribution
   certificate available to the Codemagic team.
2. Add the Enkai repository as its own app in the Codemagic team that owns
   `mira-lab-apple`. Verify that the integration has access to the Enkai App ID
   and that the selected profile belongs to Enkai and team `SDJ9ABWBH3`.
   Stop if the team or bundle ID differs.
3. Keep Apple credentials and provisioning profiles in the approved Apple
   and Codemagic stores. Codemagic variable groups require a paid team
   plan, so do not use a `groups:` entry. The `enkai-ios-testflight`
   workflow sets `ENKAI_APP_STORE_APPLE_ID: "6843089976"` and
   `ENKAI_ENABLE_TESTFLIGHT_UPLOAD: "true"` in its yaml `vars`. Kin
   authorized the first TestFlight upload in her own words at 3:08 AM PT
   on 4 December 2026 and again the same day. `ENKAI_APPLE_TEAM_ID`
   stays in yaml as `SDJ9ABWBH3`. The signing preflight workflow does not
   include the upload flag or Apple ID. Never set these on Mira.

## Signing preflight

Set `ENKAI_ENABLE_SIGNED_PREFLIGHT=true` on Enkai. In its Codemagic UI,
select `enkai-ios-signing-preflight` for the intended revision and start the
build manually. The workflow exports a signed IPA artifact for inspection.
It has no publishing section. The preflight flag enables only this workflow.

## First TestFlight upload for Kin

1. **Enkai's own App Store Connect record** for `com.kinhai.enkai.beta`
   under team `SDJ9ABWBH3` uses numeric Apple ID `6843089976`, set in the
   `enkai-ios-testflight` workflow as `ENKAI_APP_STORE_APPLE_ID: "6843089976"`.
   Refuse Mira's ID (`6837398055`), a blank or nonnumeric value, or a
   mismatched team. Verify the record's bundle ID before using the number
   to look up Enkai's builds.
2. In the **Enkai** record, open **TestFlight → Internal Testing** and create
   the group **Enkai Kin** with that exact spelling. Add only Kin. **Kin Lab
   Internal** belongs to Mira. Mira's group is not a cross-app group.
3. Kin authorized the first TestFlight upload in her own words at 3:08 AM
   PT on 4 December 2026 and again the same day. The `enkai-ios-testflight`
   yaml therefore sets `ENKAI_ENABLE_TESTFLIGHT_UPLOAD: "true"`, which
   satisfies the workflow's upload gate. In the Codemagic UI, select that
   workflow and the approved revision, then start it manually. Do not put
   the upload flag on the signing preflight workflow.
4. The workflow queries TestFlight using `ENKAI_APP_STORE_APPLE_ID` and adds
   one to the latest build number. An empty or non-integer result gives a
   starting value of zero and a build number of one. The IPA export uses
   `--custom-export-options='{"testFlightInternalTestingOnly": true}'` to
   restrict the binary to internal testing and avoid external beta review.
5. After upload and processing, confirm the build appears under the Enkai
   record. The workflow does not set `beta_groups`; Codemagic's API cannot
   add a build to an internal group created without automatic distribution,
   and that assignment was failing post-processing. Kin adds each processed
   build to **Enkai Kin** by hand in App Store Connect (TestFlight →
   Internal Testing). To have future uploads assigned automatically, recreate
   **Enkai Kin** with automatic distribution and restore `beta_groups` later.
   Verify that Kin can see and install the build.

## External or family testing

The first internal-only binary cannot be distributed to external testers.
Before a later external or family release, remove the
`testFlightInternalTestingOnly` export flag, build a new IPA with a new build
number and follow the approved external TestFlight review and group setup.

Complete the device and beta-readiness items for native sign-in, links,
calendar callbacks, and app registration in issues #4–#6. Review Sign in
with Apple for Enkai separately. [iOS TestFlight readiness](ios-testflight.md)

Codemagic references cover [iOS signing](https://docs.codemagic.io/yaml-code-signing/signing-ios/),
[App Store Connect publishing](https://docs.codemagic.io/yaml-publishing/app-store-connect/)
and [build triggers](https://docs.codemagic.io/yaml-running-builds/starting-builds-automatically/).
