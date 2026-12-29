# Beldex Ops Monitor — Android app

An Android app that opens **your** monitor's dashboard. It is a *Trusted Web Activity*: the page is
shown by the browser installed on the phone (Chrome), not by a WebView, so the dashboard's service
worker, sign-in and **Web Push notifications keep working exactly as in the browser**, including
while the app is closed. The app itself adds a launcher icon, a splash screen, a setup screen for
the monitor's address and an optional fingerprint / face lock.

It does not replace the installed web app (PWA) described in the main README; it is the same
dashboard in a package that can be handed out as an APK or published on Google Play.

> **Status.** Both kinds of build have been made and taken apart: a universal debug APK and a
> release APK for one monitor (`-PmonitorHost`), with their merged manifests and, for the release,
> the shrunk code and resources inspected. The unit tests and lint pass. At the time of writing the
> app has **not been run on a phone or emulator**: points that could only be checked on a device
> are marked *(unverified)* below.

## Two ways to build it

| | Universal build (default) | Build for one monitor (`-PmonitorHost=…`) |
|---|---|---|
| Monitor address | asked on first launch, can be changed later | fixed default, setup screen skipped (can still be changed) |
| Full screen, no address bar | when the monitor publishes the asset link (below) *(unverified)* | when the monitor publishes the asset link (below) |
| Notifications | arrive through Chrome and appear **under Chrome's name** | handed to the app: appear **under the app's name**, with the app's own notification permission *(unverified)* |
| Links to the monitor (e-mail, chat, a notification tapped while the app is closed) | open in the browser | open in the app |
| Use it when | you have no domain yet, or want one APK for several people | you have your domain — recommended, and the one to publish on Google Play |

Why the difference: Android only lets an app claim links for hosts written into its manifest at
build time, and Chrome only passes a site's notifications to an app that claims that site's links.
A universal APK cannot know your host, so it cannot do either.

## Prerequisites

- **JDK 17 or newer** (`java -version`). Android Studio's bundled runtime works:
  `export JAVA_HOME=/path/to/android-studio/jbr`.
- **Android SDK** with platform 36 and build-tools 36.1.0. Point to it with `ANDROID_HOME`, or copy
  `local.properties.example` to `local.properties` and set `sdk.dir`. Missing SDK packages are
  installed by the build if their licences have been accepted (`sdkmanager --licenses`).
- Nothing else: the Gradle wrapper (`./gradlew`) is part of the project and fetches Gradle 9.3.1
  on first use. The first build also downloads the libraries it needs.

Memory: the Gradle process itself is limited to a 1.5 GB heap (`gradle.properties`), but that is
not the whole build. The unit tests run in a second Java process with up to 768 MB, and the Java
runtime and Android's resource compiler need memory beside both. Have about 3 GB free when the
unit tests run (`testDebugUnitTest`); the other builds get by with about 2 GB.

## Build

All commands are run in this `android/` folder.

```sh
# Universal debug APK — installable straight away, signed with your machine's debug key
./gradlew assembleDebug
# → app/build/outputs/apk/debug/app-debug.apk

# The same, for one monitor
./gradlew assembleDebug -PmonitorHost=monitor.example.com

# Unit tests and lint
./gradlew testDebugUnitTest lintDebug
```

Build settings, each given as `-Pname=value`, or as a line in `local.properties` /
`gradle.properties`, or as the environment variable in brackets:

| Setting | Default | Meaning |
|---|---|---|
| `monitorHost` (`MONITOR_HOST`) | none | Host of your monitor, without `https://` (`monitor.example.com`, or `monitor.example.com:8443`). See the table above. |
| `applicationId` (`ANDROID_APPLICATION_ID`) | `io.beldex.opsmonitor` | Android's identifier of the app. Use another one (`io.beldex.opsmonitor.staging`) to install two builds side by side, and your own when publishing on Google Play. |
| `appName` (`ANDROID_APP_NAME`) | `Beldex Ops` | Name under the launcher icon. |
| `versionCode`, `versionName` | `10300`, `1.3.0` | Google Play needs a higher `versionCode` for every upload. |

The icons are generated from `public/icons/` by `python3 tools/make_icons.py` (needs Pillow); run
it again when the web icons change. Colours are in `app/src/main/res/values/colors.xml`.

## Debug and release builds

| | Debug APK | Release APK |
|---|---|---|
| Made by | `./gradlew assembleDebug` — and it is what this project's GitHub releases attach | `./gradlew assembleRelease` with **your** key (below) |
| Signed with | a throw-away debug key: one per machine, and on GitHub a new one for every build | your own key |
| Updating | **cannot be installed over** a build made elsewhere (another machine, another GitHub build, a release build): Android refuses; uninstall the app first | installs over every older version signed with the same key |
| Fingerprint for `ANDROID_CERT_SHA256` | differs from build to build: read it from the very APK you installed, and expect to set it again after the next download | always the same |
| Debuggable | yes: with USB debugging switched on, a computer the phone trusts can read and change the app's settings | no |
| For | trying the app | everyday use, handing to others, Google Play |

The APK attached to a GitHub release of this project is such a **debug build, for trying the app**.
The app keeps nothing but the monitor's address and the lock switch, so uninstalling it to update
loses only those. For an app you keep installed or give to others, make a release build signed with
a key only you have.

### Create a key, sign

**Keep the keystore and its passwords safe and backed up, and never commit them**
(`keystore.properties`, `*.jks` and `*.keystore` are git-ignored): updates must be signed with the
same key.

```sh
# 1. Create a keystore (once)
keytool -genkeypair -v -keystore opsmonitor-release.jks -alias opsmonitor \
        -keyalg RSA -keysize 4096 -validity 10000

# 2. Tell the build about it
cp keystore.properties.example keystore.properties     # then edit: file, alias, passwords

# 3. Build
./gradlew assembleRelease -PmonitorHost=monitor.example.com
# → app/build/outputs/apk/release/app-release.apk
```

Without `keystore.properties` the release build still runs but produces
`app-release-unsigned.apk`, which Android refuses to install until it is signed (`apksigner sign`).

### Signed release builds on GitHub (optional)

GitHub can sign with your key only if you give it the key. A signed release build reads it from
four repository secrets (*Settings → Secrets and variables → Actions*):

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the keystore file, base64-encoded: `base64 -w0 opsmonitor-release.jks` (macOS: `base64 -i opsmonitor-release.jks`) |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore's password (`storePassword`) |
| `ANDROID_KEY_ALIAS` | the key's alias (`keyAlias`): `opsmonitor` in the command above |
| `ANDROID_KEY_PASSWORD` | the key's password (`keyPassword`); for a keystore made by the command above, the same as the keystore's |

With all four set, the Android job decodes the keystore to a temporary file, writes
`android/keystore.properties` from the other three and runs `assembleRelease`: the release then
carries an APK signed with your key, which updates in place and keeps one fingerprint. With any of
them missing it builds the debug APK described above. In shell terms:

```sh
echo "$ANDROID_KEYSTORE_BASE64" | base64 -d > "$RUNNER_TEMP/release.jks"
printf 'storeFile=%s\nstorePassword=%s\nkeyAlias=%s\nkeyPassword=%s\n' \
  "$RUNNER_TEMP/release.jks" "$ANDROID_KEYSTORE_PASSWORD" "$ANDROID_KEY_ALIAS" "$ANDROID_KEY_PASSWORD" \
  > android/keystore.properties
(cd android && ./gradlew --no-daemon assembleRelease)
```

- Use passwords made of plain letters, digits and punctuation other than `\`: the file is read as
  Java properties, where a backslash starts an escape and other alphabets are not read reliably.
- GitHub does not hand secrets to builds of pull requests from forks; those keep building the debug APK.
- Whoever may change the workflow on a branch of the repository can use the secrets. Use a key made
  for this app only, and keep your own copy of the keystore: GitHub never shows a secret again.

## Full screen: link the monitor and the app

A Trusted Web Activity hides the browser's address bar only when the **website confirms that the
app belongs to it**. The monitor does that by serving `/.well-known/assetlinks.json`, which it does
as soon as two environment variables are set on the server:

| Variable (on the monitor) | Value |
|---|---|
| `ANDROID_APP_PACKAGE` | the app's `applicationId`; default `io.beldex.opsmonitor`, so only needed if you changed it |
| `ANDROID_CERT_SHA256` | SHA-256 fingerprint(s) of the certificate the APK is signed with, as `AA:BB:…` (32 bytes); several separated by commas |

Getting the fingerprint:

```sh
# of a keystore
keytool -list -v -keystore opsmonitor-release.jks -alias opsmonitor | grep SHA256

# of every build variant of this project (debug key included)
./gradlew signingReport

# of an APK you already have (apksigner is in <sdk>/build-tools/<version>/)
apksigner verify --print-certs app-release.apk \
  | awk '/certificate SHA-256/ {print toupper($NF)}' | sed 's/../&:/g; s/:$//'
```

A **debug APK** has the fingerprint of the machine, or of the GitHub build, that made it: take it
from the APK you installed (the third command), not from this page or from someone else's build.

With **Play App Signing**, Google re-signs the app: use the *App signing key certificate* SHA-256
from the *App integrity* page of the Play Console, and add your upload key's fingerprint
after a comma if you also install your own builds.

Then, for example in the monitor's `.env`:

```sh
ANDROID_APP_PACKAGE=io.beldex.opsmonitor
ANDROID_CERT_SHA256=AB:CD:…:EF
```

Restart the monitor and check:

```sh
curl -s https://monitor.example.com/.well-known/assetlinks.json
# [{"relation":["delegate_permission/common.handle_all_urls"],
#   "target":{"namespace":"android_app","package_name":"io.beldex.opsmonitor",
#             "sha256_cert_fingerprints":["AB:CD:…:EF"]}}]
```

A `404` means `ANDROID_CERT_SHA256` is empty or was rejected (see the monitor's log). For a
publicly reachable monitor, Google's checker gives a second opinion:
`https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://monitor.example.com&relation=delegate_permission/common.handle_all_urls`.
On the phone, `adb shell pm get-app-links io.beldex.opsmonitor` shows whether Android accepted the
link filter of a build made for one monitor (Android 12+).

Chrome checks the link when the app opens the monitor and remembers the result; after changing the
variables, close the app (swipe it away) and open it again. **Without a valid link the app still
works** — the dashboard is shown with the browser's address bar on top, like a link opened from
another app, and notifications still arrive.

## Install

```sh
adb install -r app/build/outputs/apk/release/app-release.apk
```

or copy the APK to the phone and open it (Android asks once to allow installing from that source).

First launch of a universal build: enter the monitor's address. `https://` is assumed; plain
`http://` is accepted only for addresses on the phone itself or a private network (`localhost`,
`192.168.x.x`, `10.x.x.x`, `*.local`, …), after a warning, for testing — the browser does not offer
push notifications there. The app then asks that address for `/api/session` to see whether a Beldex
Ops Monitor answers, and says what it found when none does: no such name, no answer, a certificate
Android does not accept, no https at that address (for a private address it then names the
`http://` address to enter instead), or something that is not a monitor.

That check is made by the app with Android's own networking, not by the browser, so it can fail for
an address that is right:

- **Android 7, 8 and 9 cannot use TLS 1.3 for it**, and the proxy this project sets up
  (`deploy/Caddyfile`) accepts nothing older. The browser brings its own TLS 1.3, so the dashboard
  itself opens.
- A certificate from a **certificate authority you installed on the phone yourself** is accepted by
  the browser but not by apps.
- A **VPN that covers only some apps**, or the sign-in page of a proxy in front of the monitor.

For these there is **Use this address anyway** under the message: the app saves the address without
the confirmation, and the browser opens it with its own checks. Use it only for an address you know
to be right — the app then opens whatever answers there. The rules for what an address may be
(https, or http on a private network only) still apply. An address whose name contains ß, ς or an
invisible joining character has to be entered in its `xn--` form, because Android and browsers
convert such names differently.

Then sign in and turn on **Settings → Push notifications → Enable push on this device** in the
dashboard, as in the browser.

To connect to another monitor or change the app lock: long-press the app icon → **Change server**
(Android 7.1+; on 7.0, clear the app's storage in Android's settings). With Chrome the same menu
also offers **Site Settings**: the browser's notification and storage settings for the monitor.

## Notifications and background delivery

- Alerts are **Web Push**: the monitor sends them to the browser vendor's push service, Google Play
  services wakes Chrome, and the dashboard's service worker shows the notification with its
  *Acknowledge* and *Open* buttons. The app does not have to be open. Nothing is polled, and no
  Firebase project of your own is needed.
- **Chrome must be installed and enabled.** The app uses the phone's default browser when that
  supports Trusted Web Activities and Chrome otherwise; push notifications belong to the browser
  in which you enabled them. With no such browser the dashboard opens in an ordinary browser tab.
- In a build for one monitor whose asset link is valid, Chrome hands notifications to the app:
  they are listed under *Beldex Ops*, use the app's notification permission (Android 13+ asks
  when you enable push) and pop up on screen. In the universal build they are Chrome
  notifications for your site; allow notifications for Chrome and for the site.
- **Battery optimisation.** Phones that restrict background apps delay or drop push messages. If
  alerts arrive late or only after unlocking, set battery use to *Unrestricted* for Chrome (and
  for this app), and exclude both from "sleeping apps" lists (Samsung, Xiaomi, Oppo, Huawei and
  others). Do-not-disturb and a muted notification category also silence alerts.
- Web Push needs Google Play services. On phones without them, use the monitor's **ntfy** or
  **Telegram** channel instead.

## App lock (fingerprint / face)

**Unlock with fingerprint or face** on the setup screen (and under *Change server*) puts Android's
own check — fingerprint, face, or the phone's PIN / pattern as fallback — in front of the app. It is
on by default when the phone has a screen lock, and switching it on is confirmed once. Android
performs the check; the app stores only "lock on / off".

When it asks, and when it does not:

- **It asks when the app starts fresh**: after the dashboard was closed with Back, after the app was
  swiped away from the recent-apps list, and after the phone was restarted. It also asks when a link
  opens the app, and before *Change server* (again when that screen was left open for more than
  5 minutes). Started again within 5 minutes of the last unlock, and not shut down by Android in
  between, it does not ask a second time.
- **It does not ask when you return to a dashboard that is still open.** Once the dashboard is on
  screen it belongs to the browser. Pressing Home leaves it open in the background, and tapping the
  app icon — or choosing the app in the recent-apps list — brings it back as it was, however long
  ago that was, without passing through the app. Its picture in the recent-apps list is not hidden
  either. Swipe the app away to lock it.
- **For a lock that does come back, use the dashboard's own**: *Settings → Sign-in and security →
  App lock → Require fingerprint / Face ID when opening the app*, offered once a passkey has been
  created on this phone. It is part of the page, so it covers a dashboard left open as well: after
  more than 5 minutes in the background nothing is shown or loaded until you unlock.
- The dashboard remains reachable in Chrome itself. The app's lock is a privacy screen for the app
  icon, not what protects the monitor: that is the dashboard's sign-in.

The dashboard's passkey sign-in (WebAuthn) works inside the app as well, because the page runs in
Chrome: the passkey prompt is Android's own fingerprint / face / screen-lock dialog. It is
independent of the app lock, and it is the stronger protection of the two.

## Google Play

- Build an app bundle: `./gradlew bundleRelease -PmonitorHost=monitor.example.com -PapplicationId=your.own.id`
  → `app/build/outputs/bundle/release/app-release.aab`. Use a build for one monitor and an
  `applicationId` of your own (an id can be registered on Play only once, by one account).
- Set `ANDROID_APP_PACKAGE` to that id and `ANDROID_CERT_SHA256` to the Play App Signing
  fingerprint on the monitor **before** you submit it, so that reviewers see the app full screen.
- Raise `versionCode` for every upload (`-PversionCode=10301`).
- For the data-safety form: the app itself collects and sends nothing. It makes one request, to
  the address you enter on the setup screen; everything else is the browser talking to your
  monitor.

## Limits

- One monitor per installed app (install a second build with another `applicationId` for a second one).
- The monitor needs a public or private **https** address with a certificate the browser accepts.
  A self-signed certificate is refused by the setup check and gets the browser's certificate
  warning. One from a certificate authority you installed on the phone is fine for the browser but
  refused by the setup check: see *Use this address anyway* under [Install](#install).
- The app shares Chrome's sign-in and storage for the site: clearing Chrome's data signs the app out.
- A universal build shows the address bar until the asset link is set up, shows notifications under
  Chrome's name and does not open links to the monitor. Use a build for one monitor to lift these.
- A monitor on a port other than 443 can be fully linked for the browser, but Android's own link
  check always uses port 443, so tapped links may keep opening in the browser *(unverified)*.
- Android 7.0 (API 24) or newer. On Android 7, 8 and 9 the in-app address check cannot use TLS 1.3,
  which this project's proxy requires: *Use this address anyway* is the way through there (see
  [Install](#install)). Android 7.0 also lacks the root certificate of Let's Encrypt, so the check
  reports such a certificate as not accepted.

## Project layout

```
app/build.gradle.kts                    build settings, signing, the optional per-monitor parts
app/proguard-rules.pro                  the one library class name a release build must keep
app/src/main/AndroidManifest.xml        launcher, setup, lock, notification delegation service
app/src/pinned/AndroidManifest.xml      link filter + asset statement, merged in with -PmonitorHost
app/src/main/java/io/beldex/opsmonitor/
    LauncherActivity   opens the monitor (or sends you to setup / the lock screen)
    SetupActivity      monitor address + app-lock switch
    LockActivity       fingerprint / face / screen-lock prompt
    ServerAddress      what counts as an acceptable address        (unit-tested)
    ServerCheck        the "is this a monitor?" request             (unit-tested)
gradle/libs.versions.toml               every version number
tools/make_icons.py                     launcher / splash / notification images from public/icons
```
