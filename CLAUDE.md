# CLAUDE.md

Guidance for Claude Code sessions working in this repo.

## The web build and the native app are ONE app — keep them in parity

The user tests this project through the **web build** (the Expo web export, served by the API
at `/app`), not through the native app. This is not a preference — it is forced. Expo Go on
iOS is frozen at SDK 54 (App Store 54.0.2, last updated 2025-09-23) while this project is on
SDK 57, so an iPhone cannot load the native app at all. Full background and the verification
that established it: [docs/WEB_PARITY.md](docs/WEB_PARITY.md).

**THE RULE — any change made or tested against the web version must ALSO be applied to the
native app version, in the same change.** The web build is a _testing surface_, never a
separate product. Do not fix something on web and move on; the Android APK is the actual
deliverable and it must not silently drift.

Most code already satisfies this for free: everything under `apps/mobile/app/` and
`apps/mobile/src/` compiles to both targets from the same source. The risk is confined to the
files that deliberately branch on `Platform.OS`. After any mobile change, check whether it
touches one of these:

| File                                          | Web                                  | Native                     |
| --------------------------------------------- | ------------------------------------ | -------------------------- |
| `apps/mobile/src/db/index.ts`                 | in-memory store (does not persist)   | expo-sqlite                |
| `apps/mobile/src/auth/tokenStore.ts`          | `localStorage`                       | expo-secure-store          |
| `apps/mobile/app/queue.tsx`                   | `confirm()`                          | `Alert.alert`              |
| `apps/mobile/src/ui/confirm.ts`               | `confirm()` / `prompt()`             | `Alert.alert` / `.prompt`  |
| `apps/mobile/src/components/Scanner.tsx`      | getUserMedia + BarcodeDetector       | native camera scanner      |
| `apps/mobile/src/components/PhotoCapture.tsx` | canvas frame from getUserMedia       | device camera file         |
| `apps/mobile/src/photo/capture.ts`            | `navigator.geolocation` (HTTPS only) | Play Services / GPS        |
| `apps/mobile/app/login.tsx`                   | (no-op)                              | iOS `KeyboardAvoidingView` |
| `apps/mobile/app/new/index.tsx`               | (no-op)                              | iOS `KeyboardAvoidingView` |
| `apps/mobile/src/components/SignaturePad.tsx` | needs `touchAction: 'none'`          | style key ignored          |
| `apps/mobile/src/sound/index.ts`              | blocked until a user gesture         | plays whenever asked       |

None of the last four branch on `Platform.OS` in our own source — they differ inside
`expo-camera` / `expo-location` / `expo-image-manipulator` / `expo-audio`, or in what the
browser will allow — which makes them the easiest of all to forget, because there is no
visible `if` to notice. See [docs/WEB_PARITY.md](docs/WEB_PARITY.md) for what each does
differently.

Two things deliberately have NO platform path at all, and should be kept that way:

- **The signature raster.** `src/signature/png.ts` and `raster.ts` encode the PNG in plain
  TypeScript rather than using a canvas on web and a screenshot library on device, so the
  driver's signature is byte-identical on both targets. A canvas would have been three lines;
  it would also have meant the signature under test was never the signature that ships.
- **The sound cues.** `expo-audio` has a real web implementation, so both targets play the
  same two WAV files through the same code.

Two traps that cause silent divergence:

- **`Alert` is a no-op on react-native-web.** It does not throw and does not warn — the
  promise simply never settles, so the action is silently swallowed on the surface this
  project is tested on. **Use `src/ui/confirm.ts`** (`confirmAction`, and `confirmByTyping`
  for anything destructive) rather than writing the branch again; three screens had grown
  their own copy before it was extracted. `Alert.prompt` is worse — it is iOS-only, so
  `confirmByTyping` degrades to a plain confirm on Android.
- **The offline outbox does not persist on web.** A sync-queue behaviour that looks correct in
  the browser may still be wrong on device, where the queue survives a restart. Reason
  through the SQLite path explicitly; do not infer it from web behaviour. This now matters
  more: every transfer, return and activation carries a base64 JPEG in its outbox row, so
  a page reload on web loses the photo along with the submission. One Scan bottles
  submission is one outbox row PER BATCH, each carrying its own copy of the photo.
- **A browser photo is much smaller than a phone photo.** The web capture comes out of the
  `getUserMedia` stream (typically ≤1280px), so it is already at or under the cap
  `src/photo/capture.ts` applies; a device shot is several megapixels being shrunk to it.
  Payload sizes seen in the browser are not evidence about the APK.
- **The device SQLite cache tables need a migration; the web one never does.**
  `apps/mobile/src/db/sqliteStore.ts` builds its tables with `CREATE TABLE IF NOT EXISTS`,
  which is a silent no-op on a device that already holds the previous shape. Change a
  shape of the scan index (`ScanIndexResponse`, held as one JSON row in
  `cached_scan_index`) or a column on `cached_driver` and you MUST bump
  `CACHE_SCHEMA_VERSION`, which drops and rebuilds them (they are a server mirror, so
  dropping is safe — `outbox` is deliberately never dropped). The web build backs the same
  interface with memory and is therefore always "migrated", so this class of bug is
  invisible on the surface the app is tested on and breaks only on the APK.

## A client owns its sites; a project is a job for a client

`Site` used to belong to `Project`, so the same customer's Durban existed once per job:
"Delmas" under 4521 and "Delmas" under 4522 were unrelated rows that happened to share a
spelling. Nothing could answer "which sites does McCains have?", every new project
re-typed them, and a misspelling was invisible forever.

Now `Client` owns `Site`, and `Project` points at the client. Three consequences worth
knowing before touching this area:

- **The batch form's two boxes are the client and the place.** They are labelled
  "Client" (McCains) and "Site" (Durban) — the second box is scoped to whatever client
  the first names. Everywhere a person reads it, the customer is a CLIENT and the place
  is a SITE; "location" is gone from the screens, emails and PDFs.
  Both read `GET /clients`, which IS the directory, not a `SELECT DISTINCT` over past
  batches.
- **The DTOs still say `siteName` and `siteLocation`**, sourced from `client.name` and
  `site.location`. That was deliberate: the delivery note, QR sheet, email worker and
  every history screen render unchanged. Do not "fix" the naming without accounting for
  those.
- **Ownership checks are by CLIENT.** A batch's site must belong to its project's
  client, and a transfer destination must be one of that client's sites. Both are the
  old rules stated in the new model's terms, and both are stronger than before.

Adding a place is idempotent and case-insensitive, so "durban" joins Durban instead of
founding a second one. `POST /projects/:id/sites` survives as a convenience that
resolves to the client.

## Project managers ARE the admins — there is no separate admin account

There used to be an ADMIN role on `User` (runs the console) and an unrelated
`ProjectManager` table (an email address paperwork went to), so the same person existed
twice and a project manager could not sign in. Now the role is `PROJECT_MANAGER`, and a
project manager is one person held in two rows:

- **`ProjectManager.userId` is required and unique.** Every manager record has a login
  behind it, and the database enforces it. Batches, projects and transfers still point
  at `ProjectManager` — the table was kept, not folded into `User`, because its rows
  outlive the account differently (a deleted manager keeps a row so delivery notes still
  name them).
- **Only `/admin/project-managers` creates, edits, deactivates or deletes one**, writing
  name, email and active to both rows in a transaction. `/admin/users` lists and manages
  staff only (`staffRoleSchema`): it refuses `PROJECT_MANAGER` as a role and answers
  `IS_PROJECT_MANAGER` for one, because either route through it would leave a login and
  a manager record out of step.
- **The lockout guards live on the manager routes**: you cannot deactivate or delete
  yourself, and the last active project manager cannot be removed.

## Scan bottles: every movement on one page

Transfer, Return to supplier and Activate (the old "Initialize") are no longer separate
flows with a batch picker in front. They are one page, `app/scan/index.tsx`, opened
from the big Scan bottles button on the dashboard:

1. Scan any bottles — from any batch, project or client. A label carries only the
   serial, so each is looked up in the **scan index** (`GET /scan-index`,
   `routes/scanIndex.ts`): every live cylinder with its batch, project, client, site,
   location and whether it is activated. The app mirrors it (`cacheScanIndex`) so this
   works with no signal, and applies its own submissions to the mirror
   (`applyPlan`) until the server's copy replaces it.
2. Pick ONE action. `src/scan/session.ts` decides which are allowed: bottles not yet
   activated can only be activated (and only once every new bottle of the batch is on
   the list); activated ones can only move; the two never mix. "Transfer to site" sends
   each bottle to its OWN batch's site, unless every bottle is one client's, in which
   case a different site of that client may be chosen.
3. One photo, the driver and a signature (not for Activate), submit.

**The server still records per batch.** `planSubmissions` splits the one choice into
one `POST /transfers` / `/returns` / `/initializations` per batch, each its own outbox
row and idempotency key, so the per-batch rules, emails and paperwork are unchanged. A
bottle already where it would be sent is left out BEFORE the driver signs, because the
server would otherwise refuse a batch whose bottles all were.

The two cameras (barcode scanner, photo) are never mounted together — the page has a
scanning half and a finishing half — because neither a phone nor a browser will run two
streams at once. A project manager or stores manager can add a bottle without scanning
it (typed serial, recorded as an override) and continue without a photo — but a stores
manager only for a transfer or a return: activating on someone's word alone, and adding
a batch's remaining bottles when activating, stay the project manager's. One rule,
`canOverrideEvidence(role, kind)` in `packages/shared/src/schemas/common.ts`, gates the
server (scan and photo overrides on all three routes) and the page.

## Bypass: unscanned moves, recorded after the fact

When bottles go to site, come back to stores or go back to the supplier without being
scanned (no time, labels unreadable until they are back in stores), a manager records
it afterwards from **Bypass** (dashboard tile, or "Bypass — record an unscanned move" on
the batch page): `app/bypass/` — pick the batch, choose what happened, TICK the bottles,
pick the DAY it happened (`ui/DatePicker.tsx`, no time) and why it was not scanned, and
name the driver if anyone knows who it was ("Driver not known" leaves it out).

- **It is not a separate endpoint.** It is the same `POST /transfers` / `POST /returns`,
  built by the same `buildMutation` (`src/scan/mutation.ts`, shared with Scan bottles)
  from the same `planSubmissions`, with every bottle in `overrideSerials` and
  `bypass: { occurredAt, reason }` set. Same outbox (works offline), same per-batch
  rules, emails and delivery note. Don't fork it.
- **What a bypass relaxes**: the signature (`signaturePng` null — `ReturnRecord.signaturePath`
  became nullable, with a CHECK that only a bypass may lack one) and the photo (recorded
  as `photoOverridden`), and the driver — all or nothing (`checkDriverSignOff` in
  `schemas/driver.ts`): a bypass names one completely, picked or typed, or not at all.
  `ReturnRecord.driverName` became nullable with a CHECK that only a bypass may lack
  one; `Transfer.driverName` was already nullable for pre-sign-off transfers, so it has
  no such CHECK (older rows would fail it). A missing driver reads "not recorded" on the
  email, the delivery note and the event page. `occurredAt` becomes each movement
  event's `deviceAt`; it may not be in the future or before the batch was booked in
  (`services/bypass.ts`). Who may: `canOverrideEvidence` — it is nothing but an override.
- **Recorded to the day.** The app sends now for today and local midday for an earlier
  day (`occurredAtFor`); the server judges "before the batch" by calendar date in
  `SERIAL_YEAR_TZ` and moves a moment earlier on the booking-in day up to booking-in.
  Emails, the delivery note and History show the day only (`formatDay`).
- **The date picker is ours, in plain RN** (`ui/DatePicker.tsx`, math in `ui/calendar.ts`):
  `@react-native-community/datetimepicker` has no web implementation, so it would not
  exist on the surface this app is tested on. Its floor is the batch's `createdAt`
  from the scan index.
- **It is marked everywhere it is read**: `bypass` on the transfer/return DTOs and on
  every History event, a "BYPASS" block and subject tag on the email, and "Not signed —
  recorded after the fact" with the reason on the delivery note.
- **Record it BEFORE the bottles are scanned again**: until then the system still has
  them where they were, so a live scan would be skipped as already there.

"Initialize" is now **Activate** in everything a person reads. The code, routes,
tables and the `INITIALIZE` movement type keep the old name.

## Transfers repeat; a return is final

- **A transfer** moves cylinders between stores and a site, as often as needed. Both
  directions take driver sign-off (who, phone, email, signature) and a batch photo, and
  every transfer emails the batch's project manager a `TRANSFER_NOTICE` with the batch
  photo attached.
- **A return** sends cylinders back to the SUPPLIER. It is terminal (`RETURNED`): the
  cylinder leaves rotation, leaves its cage, and stops counting anywhere. It is labelled
  "Return to supplier" in the app because "Returns" alone reads as "back to stores",
  which is a transfer. Don't merge the two.

**Drivers are picked, not typed.** `Driver` holds the regulars (name, surname, email,
phone), managed at Admin console → Drivers (`routes/drivers.ts`; `GET /drivers` is the
picker for every signed-in role). At sign-off the first option is a registered driver;
ticking "Driver not registered" types name, email and phone instead. The ID number and
ID photo are no longer asked for — older records keep theirs and still show them.
Every transfer and return COPIES the driver's name, email and phone onto itself;
`driverId` only links the profile, the server overwrites the copied details from the
profile when it exists (a phone's cache can be stale), and falls back to what was sent
when it does not (an offline submission can outlive a deleted profile). That is why
`driverId` is `ON DELETE SET NULL` — the one FK on a movement record that is not
Restrict, because the record keeps everything it needs. The picker's offline copy is
the `cached_driver` SQLite table.

**Adding cylinders to a batch re-opens activation (initialization), for the new ones only.** An
admin can add a gas (or raise a quantity) on Correct batch; `createCylinders` clears
`Batch.initializedAt`, and the next initialization requires only the cylinders with no
`INITIALIZE` event (`CylinderDto.initialized`) — never the ones already on site or
returned, which could not be scanned again. Cages are asked only for those new ones.

**Every event email is copied to the stores managers.** A new batch's QR sheet, every
`TRANSFER_NOTICE` and every return's `DELIVERY_NOTE` go to the project manager AND, via
`copyToStoresManagers` (`services/notices.ts`), to every active `STORES_MANAGER` — the
same email and attachments, payload marked `copy: 'stores'`. `emailDeliveryFor` skips
copies, so the batch screen keeps reporting the project manager's QR sheet. Tests about
the PM's own email filter them out with `notStoresCopy` (test/helpers.ts).

**The tester is copied too.** `PM_EMAIL_COPY_TO` (env, comma-separated; `render.yaml`
sets it to the account the app is tested from) gets every email a project manager
gets — those three, plus a resent QR sheet — via `copyToWatchers`, marked
`copy: 'watch'`. It skips the manager's own address and, where stores was copied, any
stores manager. Empty by default, so the test suite sees no extra rows unless a test
sets it. `emailDeliveryFor` ignores every copy, whichever kind.

**Cages and full/empty live on the cylinder, and only in stores.** `Cylinder.cage` is
1-3 and the `Cylinder_cage_only_in_stores` CHECK refuses one on anything not
`IN_STORES`, so every path that moves a cylinder out of stores must clear it (the
transfer and return claims set `"cage" = NULL`). Cages are chosen **per gas, per
drop-off** — every argon cylinder in one drop-off goes into the same cage — at
initialization (only for lines delivered to STORES; every cylinder is recorded
`IN_STORES` at intake, but a SITE line's cylinders are physically on site) and on every
transfer back to stores. Everything is booked in `FULL`; a transfer back to stores is
the one moment contents change (`emptySerials`, everything else is set FULL).
`MovementEvent.cage`/`contents` snapshot it for History and the email.

A transfer's cages are checked against what actually MOVED, after the claim
(`checkCages(..., { allowExtra: true })`): a cage for a gas whose cylinders were all
rejected is not an error. An initialization's are checked up front and extras refused.

**A cage is optional.** "No cage" is the default at initialization and on a transfer
back to stores; a gas left without one is `IN_STORES` with `cage = NULL`, and the
stores console counts it under "No cage yet". The cage is set or changed afterwards
with `PATCH /batches/:id/cages` (`routes/batchCages.ts`, screen "Change cages" on the
batch page) — the stores manager's ONE edit to a batch, open to stores managers and
project managers only. It writes nothing but `Cylinder.cage`, only on cylinders
physically in stores (`IN_STORES` and either delivered to STORES or transferred back
at least once — a SITE line's cylinders are booked `IN_STORES` but are on site), and
records a `BatchAmendment`. Every other correction stays on the project managers'
Correct batch.

The scan index carries `gasTypeId` and `deliveryPoint` per cylinder for this, offline
— `CACHE_SCHEMA_VERSION` 5. (6 added each batch's `createdAt`, the floor of Bypass's
date picker.)

## QR labels: eight to an A4 sheet, 5 mm apart

The QR sheet (`renderQrSheet` in `apps/api/src/services/pdf.ts`) prints 8 labels per A4
page, 2 across × 4 down, with 5 mm between every label and between the labels and each
edge of the paper — no header. The label size is DERIVED from that (97.5 × 68 mm): the
sheet is the single `LABEL_SHEET` constant (`cols`, `rows`, `margin`, `gap`, in mm), and
`labelSize()` / `labelSlots()` compute the rest, so changing the spacing or the count
resizes the labels without touching the drawing code. `test/qrLabels.test.ts` pins the
8 labels and the 5 mm. Labels must be printed at 100% ("Actual size").

## Project numbers are 5-3-1-2

`#####-###-#-##`, e.g. `12345-678-9-01` — one definition in
`packages/shared/src/projectNumber.ts` backs the API schema, the input mask (dashes
inserted as you type) and the `Project_projectNumber_format` CHECK. It was 6-3-1-2;
those old projects were all test data and `apps/api/scripts/remove-legacy-projects.ts`
deletes them (through `deleteProject`, the same path as the admin button) on every start
— `scripts/render-start.sh` runs it after the migrations — then VALIDATEs the
constraint. Once they are gone it does nothing. The delete confirmation on Admin →
Projects types the number through the same mask, shaped to the number on record.

## Passwords: everyone starts on `gea`, and changes their own

`DEFAULT_PASSWORD` (`gea`, in `packages/shared/src/schemas/auth.ts`) is what the seed,
both console add-forms, and the console's "Reset password to gea" actions use, and
migration `20261118130000_reset_all_passwords_to_gea` set every live account to it once.
From there each person changes their own from the dashboard's "Change password"
(`POST /me/password`), which:

- **asks for the current password** even though the caller is signed in, and answers a
  wrong one with **400 `WRONG_PASSWORD`, not 401** — a 401 makes the app's client
  refresh its token and retry the same wrong password;
- **ends every session the account holds and returns a fresh pair** for the device that
  made the change. `apiChangePassword` installs that pair itself; without it the next
  request would hit a revoked refresh token and sign the person out.

**Email addresses are case-insensitive at sign-in.** `loginEmailSchema` trims and
lowercases what was typed (phones capitalise the first letter), every address is stored
lowercased (the console lowercases on the way in; migration
`20261119150000_lowercase_emails` fixed the ones already there, skipping any pair that
differs only by case), and `/auth/login` looks up case-insensitively as a backstop.

Resetting goes back to `gea` rather than to a password the admin chooses, on purpose:
it is the one everybody already knows to try. Don't make that migration re-run — it is
a one-off, and a password someone set afterwards must survive later deploys.

## Deleting is the one place evidence may be destroyed — treat it as such

Every foreign key into the movement log is `onDelete: Restrict`, deliberately, so that
nothing can quietly erase the trail. `apps/api/src/services/adminDelete.ts` is the single
sanctioned exception, and three things about it are load-bearing:

- **The order is not stylistic.** Photos point at the transfer/return/initialization they
  evidence; movement events point at all three plus the cylinder; cylinders point at the
  line they were allocated from. Reorder these and the database refuses partway through.
- **The CHECK constraints decide what "detach" means.** `Cylinder_deployed_has_site` and
  `Transfer_site_destination_has_site` mean a record that outlives a deleted site cannot
  simply have its site nulled — a DEPLOYED cylinder must also be stood down to
  `IN_STORES`, and a SITE-bound transfer cannot survive its destination at all. Both were
  found by tests, not by reading the schema.
- **Nothing deletes without a preview.** Every entry point has a matching `*Impact()` and
  an `/impact` route so the screen can say what will go before it goes. A new delete that
  skips this is not finished.

**Users and project managers are the deliberate exceptions to the cascade.**
`Batch.createdByUserId` and `Batch.projectManagerId` are REQUIRED, so cascading either
would delete batches belonging to other clients — every job that person booked in, or
every delivery note addressed to them. Both are destroyed as records and kept as names.
Don't "fix" that asymmetry.

**Suppliers delete without taking anything.** A batch line keeps the supplier's NAME
(`BatchLine.supplierName`), so `deleteSupplier` only unlinks its lines (`supplierId`
NULL), drops its gas pairings and removes the row: no batch, cylinder or note changes,
and the supplier simply stops being offered. Its `/impact` is therefore empty; the
screen's warning uses `usageCount`. Which gases a supplier offers is editable from
either side — Gases (per pairing) or Suppliers (`gasTypeIds` on PATCH, replaced as a
set). Deleting a GAS still cascades, because its cylinders' serials belong to it.

**Clients, projects and batches delete along different seams**, and have separate
screens for it. A client and its sites are reference data; deleting a CLIENT takes their
projects and every delivery too. Deleting a PROJECT takes one job and leaves the customer
alone. Deleting a BATCH (`deleteBatch`, `DELETE /admin/batches/:id`, the bottom of
Correct batch) takes one delivery that was booked in wrong and leaves the project, client
and sites, so it can simply be booked again. Its confirmation is typed in the page, not
through `confirmByTyping`, because that degrades to OK/Cancel on Android.

## The look is a system, not a set of screens

`apps/mobile/src/ui/theme.ts` holds every colour, gap, radius, shadow and text style
the app uses, and `ui/components.tsx` builds the shared kit from them. Two rules keep
it coherent:

- **No screen invents a colour or a spacing.** If a value is not in `theme.ts`, either
  reuse one that is or add it there. A hex code in a screen is how twenty screens end
  up twenty slightly different shades of blue.
- **Colour means one thing.** Blue is _action_, green is _physically scanned_, amber is
  _an admin's assertion in place of evidence_, red is _failed_. The scan step, the
  overrides and the delivery note all lean on that distinction; a green tick next to a
  set of overrides would say "proved" about the one case that is not.

The app is pinned to `userInterfaceStyle: light` in `app.json`. It is read outdoors at
arm's length, and a half-themed dark mode reads as a broken app rather than a missing
feature. Adding dark mode means doing every screen, not most of them.

Icons are SVG paths in `ui/icons.tsx`, drawn on a 24x24 grid with a 1.8 stroke —
`react-native-svg` is already a dependency for the signature pad, so they cost nothing
and render identically on both targets.

## Rebuild the web export after every mobile change

The browser serves a **static export**, so source edits are invisible until you re-export:

```bash
npm run -w @gct/mobile export:web
```

This bakes `EXPO_PUBLIC_API_URL` and `EXPO_PUBLIC_QR_VERIFY_PUBLIC_KEY` from
`apps/mobile/.env` into the bundle at build time. If those are missing the app builds fine and
then fails at runtime with bare network errors — verify they are present in the output bundle
when the export looks right but the app cannot reach the API.

## Before calling a mobile change done

1. `npm run -w @gct/mobile export:web` — reflect it on the surface the user actually tests.
2. **Restart the API.** `@fastify/static` is registered with `wildcard: false`, which walks
   `dist-web` and registers one route per file _at boot_. After an export the bundle has a
   new content-hashed name, no route matches it, and the SPA fallback serves `index.html` in
   its place — so the browser gets HTML where it asked for JavaScript and the app is a blank
   white page with `Unexpected token '<'` in the console. Nothing about the export looks
   wrong; only the restart fixes it.
3. `npm run typecheck && npm run lint && npm test` — 504 tests baseline
   (79 shared, 355 API, 70 mobile). **Stop the dev API server first**: it shares the database
   with the test run, and its email worker polling across `resetDb()` fails tests at random.

   **`npm test` also empties the database you were demonstrating.** The suite shares it,
   truncates `ProjectManager` (`resetDb` recreates rows for the project-manager logins it
   keeps), and leaves its own `@demo.local` accounts and throwaway suppliers behind. Put it back with:

   ```bash
   npm run -w @gct/api reset:data -- --yes && npm run -w @gct/api db:seed
   ```

4. If the change touched a `Platform.OS` file above, state in your summary what the native
   path does differently and why it is still correct.
