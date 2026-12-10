# The web build, and keeping it in parity with the app

## Why we test on the web

This project is an **Android field app**. It is tested through the browser anyway, because the
user's phone is an iPhone and Expo Go cannot run this project on iOS:

|                          |                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------- |
| Expo Go on the App Store | **54.0.2**, last updated **2025-09-23** (identical in the US, GB and ZA stores) |
| This project             | **SDK 57** — the dev server advertises `runtimeVersion: "exposdk:57.0.0"`       |

Expo Go for iOS has not been updated in roughly a year. Expo does publish an SDK 57 iOS client
(`57.0.9`), but only as a simulator `.tar.gz` on GitHub, which needs a Mac and Xcode — it never
reaches the App Store. Re-installing Expo Go cannot fix this; 54.0.2 is the newest that exists.

The alternatives, for the record:

- **Android device** — Expo Go 57.0.9 ships as a directly sideloadable APK and gives full
  fidelity. This is the best option whenever an Android device is available.
- **EAS development build for iOS** — the real fix for iPhone testing. Needs an Apple Developer
  Program membership ($99/yr), plus an `ios.bundleIdentifier` and camera usage string in
  `app.json` and an iOS profile in `eas.json`. None of that exists yet; the project is
  configured Android-only.
- **Downgrading to SDK 54** — would restore Expo Go, but rolls back three SDK versions
  (React Native 0.86.3 to ~0.81) across every pinned dependency. Not recommended.

## Running the web version

```bash
npm run dev:api                          # API on :3000, also serves the web export at /app
npm run -w @gct/mobile export:web        # rebuild the static bundle
```

Then open the app at **`/app`**. In a Codespace that means the _forwarded_ URL, not localhost:

    https://<codespace-name>-3000.app.github.dev/app

`http://localhost:3000/app` only works from inside the Codespace. A browser on your own machine
has nothing listening on port 3000 and fails with `ERR_CONNECTION_REFUSED` — this is the single
easiest way to waste ten minutes here. Get the URL from the **Ports** panel in VS Code, or with
`gh codespace ports`.

From your own browser the forwarded port can stay **private** — you are signed in to GitHub.
To reach it from a phone or another device, port 3000 must be **public**, or the device gets a
302 to a GitHub login page:

```bash
gh codespace ports visibility 3000:public -c <codespace-name>
```

`SERVE_WEB_APP=../mobile/dist-web` in `apps/api/.env` is what mounts the export at `/app`.
Serving it from the API's own origin is deliberate: the web bundle then calls the API
same-origin, so CORS never enters into it.

## Which URL to open, and the one that looks like it should work

Open **port 3000's `/app`** — the static export served by the API:

    https://<codespace-name>-3000.app.github.dev/app

NOT port 8081. `npm run dev` starts the API _and_ the Expo dev server, and 8081 is the
Metro bundler: it serves the JavaScript, and there is no API behind it. A browser
loading the app from 8081 has nowhere to send `/auth/login`, and the failure looks
exactly like a dead server.

A public forwarded port also shows a GitHub interstitial — _"You are about to access a
development port served by someone's codespace"_ — once per browser session. Tap
**Continue**. A phone that has not done that yet is looking at a warning page, not at
the app.

### The API address the bundle is built with

`apps/mobile/.env` sets `EXPO_PUBLIC_API_URL=http://localhost:3000`, which is right
inside the Codespace and meaningless anywhere else: to a phone, "localhost" is the
phone. `src/config.ts` now catches exactly that case — a configured LOOPBACK address
plus a page served from a real remote origin means the configured value cannot be
right, so the serving origin wins and the reason is logged to the console:

    [gct] EXPO_PUBLIC_API_URL is http://localhost:3000, which cannot be reached from
    this browser. Using https://…-3000.app.github.dev instead.

A configured address that is not loopback is always honoured — that is someone
deliberately pointing the web build at a different API, and the app has no business
overruling it. The APK is unaffected: it has no serving origin, so its baked-in
address is all it has, and it must be a real hostname.

## The rule

**Any change made or tested against the web version must also be applied to the native app
version, in the same change.** The web build is a testing surface. The Android APK is the
deliverable, and it must not drift.

This is mostly automatic — `apps/mobile/app/` and `apps/mobile/src/` compile to both targets
from one source. Divergence is confined to files that branch on `Platform.OS`:

| File                                 | Web                                    | Native                      |
| ------------------------------------ | -------------------------------------- | --------------------------- |
| `src/db/index.ts`                    | in-memory store                        | expo-sqlite                 |
| `src/auth/tokenStore.ts`             | `localStorage`                         | expo-secure-store           |
| `app/queue.tsx`                      | `confirm()`                            | `Alert.alert`               |
| `src/components/QrCamera.tsx`        | getUserMedia + zxing-wasm (`.web.tsx`) | native camera scanner       |
| `app/login.tsx`, `app/new/index.tsx` | no-op                                  | iOS `KeyboardAvoidingView`  |
| `src/components/SignaturePad.tsx`    | needs `touchAction: 'none'`            | style key ignored           |
| `src/sound/index.ts`                 | blocked until a user gesture           | plays whenever asked        |
| `src/config.ts`                      | API defaults to the page origin        | needs `EXPO_PUBLIC_API_URL` |

Three of these branch inside a dependency rather than in our own `Platform.OS` check —
`expo-camera`, `expo-location` and `expo-image-manipulator` each ship a `.web` implementation.
That is _more_ dangerous, not less, because there is no visible `if` in our source to remind
anyone the two paths differ. What they differ in is set out below.

## What the web build cannot tell you

Passing on web does **not** mean passing on device. Eleven things genuinely differ:

1. **Offline persistence.** `src/db/index.ts` falls back to `createMemoryStore()` on web, so
   the outbox is wiped by a page reload. On device it is SQLite and survives a restart. Any
   sync-queue or offline-durability behaviour must be reasoned through on the SQLite path —
   the browser cannot demonstrate it.
2. **QR scanning.** Native uses the platform scanner (expo-camera, `QrCamera.tsx`). Web
   does NOT use expo-camera's web scanner: on iPhone Safari it decoded nothing from a sharp
   label that Chromium read from the same pixels (it grabs frames with
   `createImageBitmap(video)`, asks for no resolution so iOS sends 640x480, fetches its
   decoder from jsDelivr, and swallows every error). `QrCamera.web.tsx` instead asks for
   1920x1080, copies the visible part of each frame through a `<canvas>`, and decodes it with
   `zxing-wasm` — the same decoder, served from our own origin
   (`scripts/copy-web-assets.mjs` puts `zxing_reader.wasm` into `dist-web`, so the export
   script must keep running it). A camera or decoder that fails to start is shown on screen.
   Verified in Chromium with a fake camera, including a frame from a real iPhone; still to
   be confirmed on an iPhone itself.
3. **Token storage.** `localStorage` on web is readable by any script on the origin;
   expo-secure-store on device is Keychain/Keystore-backed. Never conclude anything about token
   security from web behaviour.
4. **`Alert` is a no-op on react-native-web.** A confirmation that appears to work on device
   silently does nothing in the browser unless it has an explicit web branch.
5. **Photo capture resolution.** `CameraView.takePictureAsync` returns a `file://` URI from the
   device camera on Android and a canvas-drawn data URL on web. The web frame comes out of the
   `getUserMedia` stream — typically 640×480 or 1280×720 — so a browser photo is _at or below_
   the 1280px cap `compressForUpload` applies, while a phone shot is a several-megapixel image
   being shrunk to it. A payload size that looks fine in the browser can be several times larger
   on device; the cap and the JPEG quality in `src/photo/capture.ts` are what actually bound it.
6. **Geolocation needs a secure context on web.** `expo-location` on web is
   `navigator.geolocation`, which browsers refuse outside HTTPS or `localhost`. A Codespace
   forwarded URL is HTTPS, so it works — but a plain-HTTP host would silently produce photos
   with `locationError` set on every capture, while the same build on device is unaffected.
   `hasServicesEnabledAsync` on web only answers "does this browser have the API", never "is
   location switched on", so that branch is effectively untestable in a browser.
7. **A queued photo does not survive a reload on web.** This is (1) again, but it matters more
   now: the outbox row for a transfer carries its JPEG as base64, and on web that lives in
   memory. Reloading the page loses the photo along with the submission. On device both are in
   SQLite and survive a restart, which is the behaviour the field depends on.
8. **Audio needs a user gesture on web, and nothing on device.** `expo-audio` runs on both
   targets from the same two WAV files, so there is no `Platform.OS` branch — but a browser
   refuses to start audio until the page has seen a real interaction, and a scan arriving from
   a camera callback is not one. `primeSounds()` is called on the dashboard tile press for
   exactly this reason; on device it is a harmless no-op. A missing beep in the browser is
   therefore not evidence of a missing beep on the phone, and vice versa.
9. **The signature pad depends on a web-only style.** `touchAction: 'none'` on the drawing
   surface is what stops a downward stroke from scrolling the page instead of drawing;
   react-native-web registers its touch listeners as passive, so it cannot `preventDefault()`
   the scroll itself. React Native has no such style key and ignores it. Remove it and drawing
   still looks fine with a mouse and breaks completely with a finger — which is the only way
   it will ever actually be used.
10. **The web build finds the API by itself; the APK cannot.** `src/config.ts` falls
    back to the origin the page was served from, which is always right on web because
    the API serves the bundle at `/app`. An installed APK has no serving origin, so it
    still needs `EXPO_PUBLIC_API_URL` baked in at build time — and a build without one
    silently talks to `localhost`, meaning the phone itself. The sign-in screen says so
    (`configWarning`), which is the only reason that failure is survivable.
11. **Coordinates inside the pad are `locationX`/`locationY`, not `pageX` minus an offset.**
    Both platforms compute them against the view holding the responder, per event. A cached
    offset measured at layout is wrong the moment the surrounding `ScrollView` scrolls, and the
    failure is silent: the strokes record, `hasInk` is true, the PNG is valid, and the
    signature is blank paper. `renderSignature` now returns the ink it actually drew and
    the sign-off (`useDriverSignOff`, used by `app/scan/index.tsx`) refuses to submit a blank one.

## Checklist before calling a mobile change done

1. `npm run -w @gct/mobile export:web` — the browser serves a static export, so an un-exported
   change is invisible and you will be testing stale code.
2. **Restart the API.** `@fastify/static` is registered with `wildcard: false`, so it walks
   `dist-web` and registers one route per file _at boot_. A fresh export has a new
   content-hashed bundle name that no route matches, the `/app/*` SPA fallback answers with
   `index.html`, and the browser gets HTML where it asked for JavaScript: a blank white page
   and `Unexpected token '<'` in the console. The export itself looks perfect. Only a restart
   fixes it.
3. `npm run typecheck && npm run lint && npm test` — stop the dev API server first. It shares
   the database with the test run, and its email worker polling across `resetDb()` fails tests
   at random.
4. If the change touched a `Platform.OS` file above — or anything going through the camera,
   the location, the image manipulator or the audio player — say in the summary what the
   native path does differently and why it remains correct.
