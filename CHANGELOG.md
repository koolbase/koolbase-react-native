## 12.55.0

Sort by a Choice field's declared order (needs the API of 6 Dec 2026): `KbSort.choices(field, dir)` orders records as the field's choices are declared, on the server, before paging. Undeclared values follow, then empty ones. Same contract as koolbase_flutter 12.66.0.

## 12.54.0

Derived values and comparison with the previous period. Needs the API with C6.

- **`aggregate` takes `derived`:** values the server works out from the request's measures, exactly and in one place, so an app does no arithmetic. `difference`, `ratio`, `percent_change` (a fraction: 0.25 is up 25%) and `share_of_total`. Each comes back in `group.derived[name]` as `{ value }`, a decimal string, or `{ value: null, reason }` where there is none: `no_value`, `zero_denominator`, `new` (from 0 to above 0: show "New", never a percentage), `no_change`, `no_prior_data`.
- **`aggregate` takes `compare`:** the same measures over the period before, in one request. `{ field, period, timezone }`, where `period` is `'day' | 'week' | 'month' | 'quarter' | 'year'` (the period so far, against the same elapsed span of the one before), `{ lastDays: n }`, or `{ from, to }`. Each group gains `previous` (`values` and `exact`); the result gains `periods` (the two windows, and `partial`), `previousMatched`, `previousAccounting` and `hasPriorData`.
- **A derived value can read the previous window:** `{ as: 'growth', op: 'percent_change', a: 'revenue', b: { measure: 'revenue', period: 'previous' } }`.
- **A request with `derived` or `compare` reads what the caller may read.** It is never answered on a collection's wider Count rule.

## 12.53.0

A field compared with another field. Needs the API with C7 (the `field` value in the typed query).

- **`KbValue.field(name)`** is another field of the same record, as the value of a condition: `KbField('stock').lt(KbValue.field('reorder_level'))`, `KbField('delivered_at').onOrBefore(KbValue.field('due'))`, `KbField('reviewer').neq(KbValue.field('created_by'))`. It works in lists, totals, charts and counts.
- **What fits:** number with number; a date with a date or a date and time; a choice with a choice of the same values; a user with a user or `created_by`; a reference with a reference to the same collection. Both fields must be declared. Anything else is refused by the server with its usual query codes.
- **A record missing either value never matches**, for every operator including `neq`. Use `isEmpty()` to find those.
- **`incompatible_units`** is refused where the fields' roles say the amounts cannot be compared, such as two currencies. Nothing is converted.

## 12.52.0

Exact totals and weighted sums. Needs the API with C5 (`exact` on aggregate answers, `sum_product`).

- **`aggregate` answers carry `exact`:** every value as a decimal string computed without floating point, beside `values`. A sum of 0.10 and 0.20 is `"0.30"`; `values` holds the nearest number. Read money from `exact` and format the string; do not turn it back into a number first. Empty against an older API.
- **A `sum_product` measure:** `{ aggregate: 'sum_product', field: 'amount', by: 'probability', as: 'weighted' }` adds up the product of two fields over the records where both are numbers. `byScale: 100` says `by` is a percentage stored 0 to 100.
- **`accounting[name].skippedByField`** on a `sum_product`: how many skipped records lacked a usable number in each of the two fields.
- **Two new refusals to expect** on totals over fields with a money role: `mixed_currencies` (amounts in more than one currency, neither grouped by the currency field nor filtered to one) and `incompatible_units` (the product of two amounts of money).

## 12.51.0

Writes that run exactly once. Needs the API with E4a idempotency (the `Idempotency-Key` header).

- **`insert`, `update`, `delete`, `upsert` and `batch` take `{ idempotencyKey }`.** One key per logical write, the same on every retry of it: the server runs the write once, a retry gets the original answer, and the same key with a different write throws `KoolbaseConflictError` with code `idempotency_key_reused`. Without a key, nothing changes.
- **`db.mutate(operations, { idempotencyKey })`** runs operations atomically, exactly once, and says whether this call ran them (`replayed: false`, `results`) or the server had already (`replayed: true`, with `outcome`: what the original write did, and `current`: each record as it is now, never merged). A record you can no longer read comes back as `{ $id, readable: false }` without values.
- **The offline queue sends each queued update's and delete's own id as its key.** An update whose response was lost now replays as a success instead of meeting its own new revision as a conflict.

## 12.50.0

Conditional batches, and conflicts that never show what you cannot read. Needs the API with E4a (conditional batch deletes, `readable` on conflicts).

- **`BatchOp.update(id, data, { expectedRevision })` and `BatchOp.delete(id, { expectedRevision })`** make a batch op conditional: it applies only if the record still carries that revision, and a mismatch rolls back the whole batch with `KoolbaseRevisionMismatchError`. Without the option, ops are unconditional, as before.
- **`KoolbaseRevisionMismatchError.readable`**: `false` when you may not read the record now. The server then withholds it and says only the revisions, so `current` is undefined. `true` when `current` carries the record. Undefined from an older API. An offline conflict on a withheld record keeps working: its server version is unknown, and every field you changed counts as divergent.
- Revisions up to 2^53 − 1 travel exactly.

## 12.49.0

A batch re-reads the lists it changed. Used by apps the Koolbase Designer exports (a phone list's bulk Set status and Delete).

- **Fixed: a batch that updated or deleted records left the lists on screen as they were.** Only a batch's inserts and upserts re-read their collection's live queries. Now every collection the batch wrote does: an update's by the record it returned (or the device's saved copy), a delete's by its saved copy, and a delete's saved copy is removed. A record never read on this device re-runs every live query rather than a guess, as a single delete does.

## 12.48.0

One copy of the SDK in a React Native app, and re-reading after writes for anything drawn from a collection. Used by apps the Koolbase Designer exports (a list's status filters with their counts, Quick edit).

- **Fixed: a list on screen did not re-read after the app's own write (Expo).** Metro took the hooks (`@koolbase/core/react`) from the CommonJS build and everything else from the ES module build: two copies of the core, so a write told one copy's lists and the lists on screen were in the other. Realtime updates were lost the same way. Every package, and the `./react` entry, now names its ES module build under `"react-native"`, which Metro reads before `"main"`; `npm run check:entries` keeps it so.
- **`onCollectionWrite(collection, run)`** runs `run` after every write this app makes to `collection` (insert, update, upsert, delete, a batch, a synced offline write), as a list re-reads. For a count, a total or a chart drawn from it. Returns the stop.

## 12.47.0

Signed-in devices, named. Used by apps the Koolbase Designer exports (Settings' Signed-in devices); needs the API with it.

- **`Koolbase.auth.listSessions()`** lists every device still signed in, not only those used in the last 15 minutes, this device first. Each session also has `device` ("Chrome on macOS", "iOS 18.1"), `lastActiveAt` (its last renewal) and `signedInAt`. An older API sends none of them: "Unknown device", and the session's own `createdAt` for both times.

## 12.46.0

What the app's two-step setting allows. Used by apps the Koolbase Designer exports (Settings' two-step sign-in); needs the API with it.

- **`Koolbase.auth.mfaStatus()`** also returns `offered` (false when the app does not offer two-step sign-in, so nothing can turn it on) and `required` (true when it is required, so nothing can turn it off). An older API sends neither: they read as offered and not required.

## 12.43.0

Told when flags and config arrive. Used by apps the Koolbase Designer exports (G7: Feature switch and Announcement).

- **`Koolbase.onRemoteChange(listener)`** calls `listener` each time a bootstrap brings flags and remote config: the first load after `initialize`, and every refresh. It returns the function that stops it. A screen that reads `isEnabled` or `configString` draws again once the values are there, instead of showing the defaults until something else redraws it. A listener that throws never stops the others; a failed bootstrap tells nobody and keeps what was there.

## 12.42.0

Location queries. Same contract as koolbase_flutter 12.56.0; needs the API with location fields.

- **`KbField(name).within(lat, lng, km)`** reads the records at most `km` from a point by great-circle distance; a record with no position never matches.
- **`KbSort.near(name, lat, lng)`** orders them nearest first, records with no position last.
- A location is stored as `{"lat": ..., "lng": ...}`; the server refuses any other shape.

## 12.41.0

A refused Run preview says why. Same contract as koolbase_flutter 12.55.0.

- **`KoolbasePreviewError`** is raised when the API will not serve a Run preview: "This preview has ended. Press Run in the Koolbase Designer for a new one." (`preview_not_live`), or "This preview can only use its own project's Koolbase key." (`preview_origin_mismatch`). Before, it surfaced as a bare permission error, and in payments as a session failure that signed the person out. Like a refused key, it never signs anyone out. Only Run previews meet it, never a published app.

## 12.40.0

The store link on a version check. Same contract as koolbase_flutter 12.54.0.

- **`checkVersion`** returns `storeUrl` when an update is due and the dashboard's version policy has a store page for the app's platform. Before, the server kept the store page but no app could read it.
- **The version policy is the app's own platform's**: the API now answers iOS with the iOS policy and Android with the Android one, falling back to All platforms; a web app gets none, since a browser always loads the latest site. This is a server change: earlier SDK versions get the right policy too.

## 12.39.0

A device registers as its signed-in person's (R138). Same contract as koolbase_flutter 12.53.0.

- **`Koolbase.messaging`** is here: a browser's FCM token registers as `web`.
- **`registerToken`** sends the signed-in person's session, so the API ties the device to them -- before, every registration was ownerless and sends to a user never reached their devices. The platform is `android`, `ios` or `web`; anything else is refused before sending. Signing in or out registers the last token again by itself. `userId` is kept but ignored (the API takes the owner from the session).
- **`initializeForTesting`** keeps messaging on, so the test's server sees a device register.

## 12.38.2

Discarding a refused change shows the server's version (R125). Same contract as koolbase_flutter 12.52.8.

- **`resolveWithServer` and `abandon`** put the server's version in the device's saved copy and tell what shows the collection, so a shown record or list stops showing the discarded change -- offline too.

## 12.38.1

A shown record follows the app's own writes (R125). Same contract as koolbase_flutter 12.52.7.

- **`useRecord` / `KoolbaseRecordController`**: after the app updates the record -- or anything in its collection -- it shows the device's saved copy at once (which holds the change, made online or queued offline), then the server's, without `refreshing`. Before, a shown record kept its old values until the screen was opened again.
- **An offline `update`** now tells what shows its collection, as an online one does.

## 12.38.0

A test mode: the SDK against a fake server (R49). Same contract as koolbase_flutter 12.51.0.

- **`Koolbase.initializeForTesting({ fetch, baseUrl?, publicKey? })`**: `initialize` itself runs, with the given `fetch` for every request, an in-memory session and platform, and no analytics or messaging, so a test can sign in, have the session end and sign out while the SDK's own auth and session code runs.
- **`Koolbase.resetForTesting()`**: the SDK as before `initialize`, for the next test.

## 12.37.0

Sign in with Apple tokens can be revoked when an account is deleted (A0 piece 6). Same contract as koolbase_flutter 12.50.0.

- **`signInWithApple({ authorizationCode, client })`**: pass the Apple credential's `authorizationCode`, and the server keeps the token it revokes when the account is deleted, as Apple asks. `client: 'web'` when the code came from Apple's web sign-in. Both optional; without them sign-in works as before, and that account's token can't be revoked.

## 12.36.0

Below a count minimum, a count says "fewer than" (#299). Same contract as koolbase_flutter 12.49.0.

- **`KoolbaseAggregateResult.fewerThan` and `KoolbaseAggregateGroup.fewerThan`**: below the collection's count minimum the API does not say the number -- show "Fewer than N", never 0. Absent when the number is said. Only a count that sees beyond what the caller may read, under the collection's Count rule.

## 12.35.0

A rate-limited request says when to try again (#244). Same contract as koolbase_flutter 12.47.0.

- **`RateLimitError.retryAfter`**: whole seconds until the server would take the request again -- its `retry_after`, or its `Retry-After` header -- for a countdown ("Resend in 7:42"). Null when it did not say. An emailed sign-in code refused for sending too many now carries it.

## 12.34.0

Totals take the typed filter. Same contract as koolbase_flutter 12.45.0.

- **`db.aggregate({ filter, timezone })`**: the same tree a list's query takes (#165): and/or groups, ranges, dates, relative times. "Upcoming events" now counts exactly what the list shows; the server applies it inside the read rule.
- **One language per total**: `filter` with `where` throws `TypeError` before anything is sent. Existing totals are sent exactly as before.

## 12.33.0
Search by meaning takes the typed filter (#173). Same contract as koolbase_flutter 12.43.0.

- `searchSemantic({ filter, timezone })`: the same `KbWhereNode` tree `query()` takes (#165), applied inside the collection's read rule in semantic, lexical and hybrid modes. The device's zone unless one is named. `filter` with `where` throws before anything is sent; existing searches are unchanged.

## 12.32.0
Typed queries (#165): filters with and/or groups, ranges and dates, and sorts by a field's declared type. Same contract as koolbase_flutter 12.42.0.

- **`where: KbWhere.and([...])`** in `db.query()` options: a tree of conditions. `KbWhere.and` / `KbWhere.or` group them, up to 3 deep. `KbField(name)` gives the operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`, `startsWith`, `isIn`, `notIn`, `between`, `before`, `after`, `onOrBefore`, `onOrAfter`, `on`, `isEmpty`, `isNotEmpty`, `isTrue`, `isFalse`. The server checks each against the field's declared type and runs the filter after the collection's read rule, so a filter only narrows what the caller may read.
- **Operands the server resolves**: `KbValue.now()`, `startOfToday()`, `startOfTomorrow()`, `startOfWeek()`, `startOfNextWeek()`, `startOfMonth()`, with an offset, and the signed-in caller, `KbValue.callerUserId()` / `KbValue.callerClaim(name)`, read from the session, never from the app.
- **`sort: [KbSort.desc('featured'), KbSort.asc('starts_at')]`**: up to 3 fields, typed by the declaration, empty values last both ways, ties broken by the record's id.
- **Time zone**: relative times and `on` resolve in the device's IANA zone (`Intl`), or the one named with `timezone: 'Europe/London'`.
- **Collections**: the collection controller takes the same as `filter`, `sort` and `timezone` (its `where` stays the equality map).
- **One language per query**: combining `where`/`sort`/`timezone` with `filters`/`orderBy`/`orderDesc` throws `TypeError` before anything is sent. Existing queries are sent exactly as before.
- **Refusals** (`query_invalid`, `query_too_complex`, `query_operator_invalid`, `query_field_untyped`, `query_timezone_invalid`, `query_caller_path_invalid`, `query_sort_invalid`, `query_sort_untyped`) arrive as `KoolbaseValidationError` with the code.
- **Caching**: a typed query, its zone included, is its own cache entry.

## 12.31.0
A failed Koolbase request leaves a trace in a development build (#169). Same contract as koolbase_flutter 12.41.0.

- **Development log of failed requests**: in a development build (React Native's and Expo's `__DEV__`, else the bundler's `NODE_ENV`), every Koolbase request that fails as the caller receives it prints one `console.warn` line, `[Koolbase] POST /v1/sdk/auth/email/code -> 401 invalid_public_key: ...`: the method, the path, the status and the server's reason. Never the host, the query, a header, the key, a token or the request body. A 401 that renewing the session answers is not printed. A release build, or unbundled code with neither signal, prints nothing.
- **Covered**: every request through `koolbaseFetch` and `sessionFetch`: auth, data, storage, Functions, analytics, flags and messaging.
- **Tested**: the line carries the method, path, status and reason and none of the key, token, query, host or body; a success prints nothing; a 401 renewal answers prints nothing; the caller still reads the whole response.

## 12.30.0
A refused app key is reported as the setup problem it is, never as a wrong password and never by signing the user out (#168, #169). Same contract as koolbase_flutter 12.40.0.

- **`KoolbaseInvalidPublicKeyError`** (`invalid_public_key`, 401): the app's Koolbase key is unknown or revoked, or its project is deleted or not ready. The API answers this on any route since #169. It is deliberately not a `KoolbaseUnauthenticatedError`, so it never clears the session.
- **Behaviour change**: a sign-in call's 401 without a recognised code used to become `InvalidCredentialsError` ("Invalid email or password"), whatever the cause. It is now a generic `KoolbaseAuthError` carrying the server's reason. A refresh's 401 is still a session that expired. The API sends `invalid_credentials` whenever a password is wrong.
- **Covered surfaces**: auth (with Apple and Google sign-in), data, storage, Functions, fiscal and the offline sync engine.
- **Tested**: the code maps to its error on each surface; a data 401 for the key does not sign anyone out, and any other data 401 still does.

# Changelog

Each version covers all three packages: @koolbase/core, @koolbase/react-native and
@koolbase/js. Earlier history: https://docs.koolbase.com/changelog

## 12.29.0

Errors the API added in #161 and #162 arrive as their own classes, not generic ones. Same contract as koolbase_flutter 12.39.0.

- **`KoolbaseServiceUnavailableError`** (`placement_unavailable`, 503): the project's database could not be reached just now; nothing was read or written. `retryable` is true. Any request can meet it: a query, an upload, a sign-in.
- **`KoolbaseAutoEmbeddingManagedError`** (`auto_embedding_managed`, 409): the vector field is filled by automatic embedding, so `setVector`, `deleteVector` and text sent for it are refused. Write the record's fields; the vector follows.
- **`KoolbaseReembedConfirmationRequiredError`** (`reembed_confirmation_required`, 409): a change to a field's embedding would embed the collection again. `estimate` carries the records, estimated input tokens, provider, model and who is billed; send the change again with `confirm_reembed: true` to make it.
- **`KoolbaseEmbeddingModelUnsupportedError`** (`embedding_model_unsupported`, 400): a model Koolbase does not offer, one shut down by its provider, or a size it cannot store.
- **Behaviour change**: a `placement_unavailable` 503 used to arrive as a generic `KoolbaseDataError` or `KoolbaseStorageError`. It is now the shared `KoolbaseServiceUnavailableError` (like `KoolbasePlanLimitError`), so a catch-all `instanceof KoolbaseDataError` no longer sees it; catch `KoolbaseError` for every SDK failure.
- **Tested**: each code maps to its class and reports itself, in the database, storage and auth mappings; the estimate rides along.

## 12.28.0

A search the server cannot run never replaces the list (#160). Same contract as koolbase_flutter 12.38.0.

- **`searchLoadedOnly`** (`CollectionState`, `useCollection`): true while the search is not run on the server, so `records` are the list unsearched and an app filters them itself. Either the server refused the list's search -- a `field_search` it will not take, as when the collection's fields changed since the app was built; it is not asked again while the controller lives -- or the search is wider than the server takes (a Choice matching more than 100 values, text over 100 characters), which is not sent.
- **`searchError`** is unchanged in meaning (the server could not answer: offline, say) but is now meant to be shown beside the records, not instead of them: they are the list as last loaded, for the app to filter.
- **Tested**: refused -- the list unsearched and not asked again, on a search, a first load and a refresh; too wide -- not sent, a narrower one is; text over 100 characters.

## 12.27.0

Search on the server (#160). Same contract as koolbase_flutter 12.37.0.

- **`query(collection, { fieldSearch: { text, fields, choices } })`**: records whose named text fields contain the text, ignoring case, inside the read rule and the filters and before the page -- so `total` and every page are of the matches. A Choice field is searched by its labels (`{ field, values, listed }`: the values whose label matches, and every value it declares). Empty text is no search. Needs the API with `field_search`.
- **`KoolbaseCollectionController.setSearch(search)`** and **`useCollection(collection, { search })`**: the list shows the search's matches, page after page. Changing the search keeps the controller and what it shows, and searches once the typing pauses (`searchDelayMs`, 250); the newest search wins, and the server's answer replaces what is shown, never merged with it. `searching` is true until the server answers -- what an app filters from the records meanwhile is a preview -- and `searchError` says when it could not.
- **Tested**: the request, debounce, newest wins, replaced not merged, paging inside the search, the error, the same search twice.

## 12.26.0

The profile photo as a file. Same contract as koolbase_flutter 12.36.0.

- **`KoolbaseUser.avatar`** (`KoolbaseAvatarFile`: `bucket`, `path`): where the photo is stored, when it is one of the user's files. Read it like any stored file -- in one of the project's image presets, and signed when the bucket is private.
- **`updateProfile({ avatar })`**: sets the photo to a file the user uploaded -- the bucket and path the upload returned. A file someone else uploaded is refused. `avatarUrl` then follows it: a public bucket's permanent link, absent for a private one. **`avatar: null`** removes the photo. Not with `avatarUrl`; setting `avatarUrl` stops the photo being a file.
- **Tested**: read and kept as `currentUser`, what updateProfile sends, both at once refused.

## 12.25.0

The signed-in user's claims (#155b). Same contract as koolbase_flutter 12.35.0.

- **`KoolbaseUser.claims`**: the trusted claims this user may read about themselves -- a role, an organisation -- only the keys the project's owner made readable by the user (Auth -> Claims -> a definition's "Readable by the user"). Absent when there are none. On every session and on `getCurrentUser()`; a changed role arrives on the next refresh.
- **Tested**: read from the server's user; absent when there are none.

## 12.24.0

Presets for private buckets (#146). Same contract as koolbase_flutter 12.34.0.

- **`storage.getDownloadUrl(bucket, path, versionId?, { preset })`**: names one of the project's image presets. An image's current version is given sized as the preset says -- a private bucket's as a signed address good for an hour, issued after the bucket's rules let this person see the file. Anything not an image is given as it is.
- **Tested**: the preset sent when given, none when empty.

## 12.23.0

Image presets for stored files (#146). Same contract as koolbase_flutter 12.33.0.

- **`storage.publicUrlFor({ ..., preset })`**: names one of the project's image presets (Storage → Presets). The URL is the named-preset form, `cdn.koolbase.com/p/{project}/{preset}/{bucket}/{path}`, sized at the edge as the preset says; a transform is not used with it. Public buckets only, as presets are.
- **Tested**: the preset URL with an encoded path, and an empty preset as none.

## 12.22.0

Malware scanning (storage S6) and declared-field codes (#116, #117). Same contract as koolbase_flutter 12.32.0.

- **`KoolbaseStorageMalwareError`** (`malware_found`): an upload refused because malware was found in it. Nothing of it was kept; the message names what was found.
- **`KoolbaseStorageQuarantinedError`** (`quarantined`, 423): a file found to contain malware after it was stored. No link is given for it.
- A refused write's field `code` may also be `too_small` or `too_large` (a number outside its declared minimum or maximum) and `user` (a user field given something that is not a user's id).
- **Tested**: both codes map to their errors, and 423 without a code to quarantined.

## 12.21.0

Several uploads in a queue (storage S4). Same contract as koolbase_flutter 12.31.0.

- **`useUploadQueue({ concurrency })`** from `@koolbase/react-native` and `@koolbase/js/react`: `items` (each with its own `status`, `progress` and `error`), `progress`, `running`, `done`, `failed`; `add(files)`, `cancel(id)`, `cancelAll()`, `retry(id)`, `clearFinished()`, `whenIdle()`. Its data half, **`KoolbaseUploadQueue`**, is in `@koolbase/core`.
- Three at a time unless set, in the order added; each file is its own upload task.
- A queued file cancelled never starts; one uploading stops; once verifying it lands or fails on its own. A failed or cancelled file can be tried again. A failure never stops the others.
- `progress` is the files' average, a cancelled one left out.
- **Tested** on both adapters.

## 12.20.0

One file's details as state (storage S4). Same contract as koolbase_flutter 12.30.0.

- **`useFile(bucket, path)`** from `@koolbase/react-native` and `@koolbase/js/react`: `status` (`'loading' | 'loaded' | 'notFound' | 'error'`), `file`, `error`, `refreshing` and `refresh()` -- for a file detail screen. Its data half, **`KoolbaseFileController`**, is in `@koolbase/core`.
- An empty path is not found, with no request; not found is not an error.
- **Shows changes by itself**: after an upload, delete, move, metadata change or restore made through the SDK in its bucket, the file is read again -- deleted or moved away, it is notFound.
- Stale beats blank; an answer a later load superseded is dropped.
- **Tested** on both adapters.

## 12.19.0

A bucket's files as list state (storage S4). Same contract as koolbase_flutter 12.29.0.

- **`useFiles(bucket, { prefix, sort, descending, limit })`** from `@koolbase/react-native` and `@koolbase/js/react`: `status`, `files`, `error`, `refreshing`, `loadingMore`, `hasMore`, `refresh()` and `loadMore()` -- the files the signed-in person may view, a page at a time. Its data half, **`KoolbaseFilesController`**, is in `@koolbase/core`.
- **Lists reload by themselves** after an upload, delete, move, copy, metadata change or restore made through the SDK in their bucket.
- Stale beats blank: a failed refresh or loadMore keeps what is shown; a file is never shown twice; an answer a later load superseded is dropped.
- **Tested** on both adapters.

## 12.18.0

Large uploads in parts, resumable; downloads you can follow (storage S3). Same contract as koolbase_flutter 12.28.0.

- **A file over 16 MiB goes up in parts** (`KoolbaseStorage.multipartThreshold`): three at a time; a part that fails for a passing reason is sent again, up to four times; an expired link is renewed. `upload` and `startUpload` choose this themselves.
- **Resume**: `task.uploadId` resumes a failed upload with `storage.resumeUpload({ bucket, uploadId, file })`, for a day, sending only what is missing. Cancelling abandons it.
- **`storage.download({ bucket, path, onProgress, signal })`** returns a Blob, reporting bytes as they arrive (XMLHttpRequest in browsers and React Native, a streamed fetch elsewhere).
- **`KoolbaseUploadIncompleteError`** (`missing`) and **`KoolbaseDownloadCancelledError`**. Needs the Koolbase API from October 2026.
- **Tested** on both adapters.

## 12.17.0

Move and copy a file (storage S1b). Same contract as koolbase_flutter 12.27.0.

- **`storage.move({ bucket, from, to, toBucket? })`** and **`storage.copy(...)`**: within a bucket or into another, without uploading again. The bucket's rules decide (a copy needs view on the file, a move needs delete on it; both need upload at the destination, whose limits apply as to an upload). The destination must be free. Within one bucket a move keeps the file's kept versions.
- **`KoolbaseStorageFileInUseError`** (`field`, `records`) and **`KoolbaseStorageNameHasHistoryError`**. Needs the Koolbase API from October 2026.
- **Tested** on both adapters: each request, the file that comes back, and the refusals.

## 12.16.0

Uploads you can follow and cancel, and a bucket's files (storage S1). Same contract as koolbase_flutter 12.26.0.

- **`storage.startUpload(options)`** returns a `KoolbaseUploadTask`: `onProgress(listener)` (`pending`, `uploading` with `bytesSent` of `bytesTotal`, `verifying`, then `completed`, `failed` or `cancelled`), `cancel()` until the server begins checking the bytes, and `result`. In the browser and React Native the bytes go through XMLHttpRequest, which reports them as they are sent.
- **`upload` calls `onProgress(percent, progress)`** (it was declared and never called) and takes an `AbortSignal` as `signal`. The confirm now names its upload (`upload_id`).
- **`storage.listFiles({ bucket, prefix, limit, cursor, sort, descending })`**: a page of the files you may view -- the bucket's view rule is checked on every file; pass `nextCursor` back for the next page. **`storage.getFileInfo(bucket, path)`**: one file's details.
- **Typed errors**: `KoolbaseUploadCancelledError`, `KoolbaseUploadNotFoundError`, `KoolbaseStorageBusyError`, `KoolbaseStorageInvalidCursorError`, `KoolbaseStorageSignInRequiredError` (nobody signed in; the session is left alone); `not_allowed` is a `KoolbaseStoragePermissionError`. Needs the Koolbase API from October 2026.
- **Tested** on both adapters: progress through every state, a cancel mid-transfer (the transfer aborted, nothing confirmed), a cancel before the bytes, an AbortSignal, a dropped connection, fetch where there is no XMLHttpRequest, a React Native file URI, the listing, and each new error.

## 12.15.0

Sessions that last, and end cleanly (#96, #104). Same contract as koolbase_flutter 12.21.0.

- **A restart asks the server.** `auth.restoreSession()` checks a saved session whose token has not expired yet, instead of trusting it. A session ended on the server (signed out elsewhere, revoked) restores as `RestoreResult.Expired` and the saved copy is removed, so the app opens signed out. No network restores as `Offline` and keeps the session.
- **A refused request renews the session and goes again.** Database, storage, functions, sync and fiscal requests that the server refuses as unauthenticated renew the session once and are sent again with the new token; the caller never sees it.
- **Only a refused renewal ends a session.** No network, or a server error, keeps it: the request fails and the session is renewed when the network returns.
- **`auth.lastSignOutReason`**: `'signed_out'` when the person signed out (or deleted the account), `'session_ended'` when the session ended on its own, `null` while signed in.
- **Two tabs renewing at once** share the winner's session from the storage they share instead of both being signed out. Needs the Koolbase API from October 2026.
- **Tested** on both adapters: restart after signing out, a revoked session, a good session, offline, an expired token renewed, a refused request renewed and sent again, a refused renewal signing out, no network keeping the session, and two tabs.

## 12.14.0

Offline observability: what an app needs to show offline state honestly.

- **`Koolbase.connectivity`** -- `'unknown' | 'online' | 'offline'`, with `getState()` and `subscribe()` (the shape `useSyncExternalStore` takes). Whether the device reports a connection: a hint, not a promise the server is reachable. `unknown` until the platform first answers, so an app neither flashes "offline" nor runs online-only logic on a guess. Browser: `navigator.onLine` and its events; React Native: NetInfo.
- **`db.watchPendingWrites(listener)` and `db.watchConflicts(listener)`** -- the current list at once, and again on every change, including changes made by another tab (BroadcastChannel) and a sign-in or sign-out. `null` while signed out, never a fake empty list.
- **Saved-first record views.** `db.getSaved(id)` returns the device's saved copy of a record (with changes queued on this device applied) without the network. `useRecord` / `KoolbaseRecordController` show it at once with `isSaved: true` while the server is asked: success replaces it (`isSaved: false`), failure keeps it (`isSaved` stays true), not found is `notFound`. Opening a record offline now shows the saved copy instead of an error.
- **Fix: a second offline edit no longer drops fields.** A record with queued edits was projected from the edits alone, so a second offline edit to it lost every field neither edit touched -- in what the app was handed back and in the saved copy -- until the next sync. The chain now starts from the record as it was read.
- **Saved lists follow offline changes.** An offline edit updates the record in saved lists; an offline delete removes it from them.
- **Tested**: connectivity's unknown/answer/event order, watchers (at once, on change, across tabs, signed out), saved-first in each outcome, and saved lists after offline edits and deletes.

## 12.13.1

Offline correctness fixes.

- **A refused offline add no longer lingers in saved lists.** When the server refuses an add made offline (a unique value taken, a rule not met), the record is now removed from the device's saved record and from every saved list that held it; the conflict keeps the user's data. Before, it stayed in saved lists until a later refresh happened to replace them. (An earlier release described this fix but did not contain it.)
- **Writes held behind a conflict stay held.** Later queued changes to a record with an undecided conflict now wait across sync passes and restarts, instead of being sent on the next pass against a state they were not made for, each becoming its own conflict.
- **Deciding a conflict releases what was held behind it correctly.** Keep mine, merge, keep theirs and abandon now rebase the record's other queued changes onto the state it is now in, in the same step that removes the conflict -- as the Flutter SDK does.
- **Tested** without relying on timing: the refused add with a server that never answers a list, held writes on a later pass, and each resolution's rebase.

## 12.13.0

- **Realtime for signed-out visitors.** With nobody signed in, live lists and live record views on a collection anyone can read (read rule `public`) now update live: the SDK connects with the project's public key. Any other collection behaves as a normal list or view until a user signs in. Needs the Koolbase API from 2026-10-04 or later.
- **Follows sign-in and sign-out.** Signing in, signing out or switching user replaces the realtime connection with one for the new session and resubscribes everything; a token refresh for the same user changes nothing. `KoolbaseRealtime.sessionChanged()` does this; `@koolbase/js` and `@koolbase/react-native` call it from `onAuthStateChange`.
- **Never public-only by mistake.** Signed in without a usable token right now, or a token that fails to refresh: the SDK tries again later, as before, rather than drop to public-only.
- **Tested.** The public-key connection and its messages, events reaching subscribers, no fallback while signed in, sign-in and sign-out replacing the connection, a refresh keeping it, nothing opened with nothing subscribed, and a session change while the token is on its way.

## 12.12.0

- **Live record views: `useRecord(collection, id, { live: true })`** (also `new KoolbaseRecordController(db, collection, id, { live: true })`). When Koolbase realtime reports a change to THIS record, it is read again silently -- no `refreshing` state -- and a burst of changes within 250 ms is one read. When it is deleted, the view is `notFound` at once, and a read still in flight is dropped. Changes to other records in the collection are ignored: no extra reads.
- **One connection.** Live records and live lists share the app's single realtime connection (12.11.1).
- **Needs a signed-in user**, as realtime does; until there is one, a live record view behaves as a normal one. With no id there is nothing to follow and nothing subscribes. Without the option nothing changes.
- **Tested.** A silent re-read on a change, other records ignored, one read for a burst, a delete at once and without a read, a delete dropping a pending re-read, no subscription unless live or without an id, dispose unsubscribing and cancelling, and a live view without a realtime client.

## 12.11.1

- **One realtime connection per app, closed when nothing needs it.** Subscriptions made while the session token was still being read -- two live lists on one screen, React's development double start -- each opened their own connection, and every one but the last stayed open for good. The client now claims the connection before reading the token, so they all share one.
- **An unused connection closes.** When the last subscriber leaves, the connection closes after a moment (`KoolbaseRealtime.idleGraceMs`, 1 s). A subscriber back within it -- navigating back to a screen -- keeps the same connection; one after it opens a fresh one at once. Nothing reconnects without a subscriber.
- **Sturdier.** A token that fails to load, or a connection that cannot be created, no longer leaves the client stuck; if everyone left before the token arrived, nothing is opened; unsubscribing twice is harmless.
- **Tested** with a stand-in WebSocket: one connection for many subscriptions, unsubscribing only when the last subscriber leaves, the close after the moment and no reconnect, reuse within the moment, a fresh connection after it, nothing opened for nobody, and recovery from a failed token.

## 12.11.0

- **Live lists: `useCollection(collection, { ..., live: true })`.** When Koolbase realtime reports a record created, updated or deleted in the collection, the list re-reads its first page silently, as it does after the app's own writes -- no `refreshing` state, and a burst of changes within 250 ms is one read. The list's own query is what re-runs, so filters, order, read rules and paging stay exactly right. Also on `KoolbaseCollectionController` (`CollectionQuery.live`).
- **Needs a signed-in user**, as realtime does. Until there is one, a live list behaves as a normal list. Without the option nothing changes, including the cache key of every existing query.
- **Tested.** A silent re-read on an event, one read for a burst, no subscription unless live, dispose unsubscribing and cancelling a pending re-read, a live list without a realtime client, and the query key.

## 12.10.0

- **`useCollection` and `useRecord` in the browser: `@koolbase/js/react`.** The same hooks React Native apps use, bound to `@koolbase/js`'s `Koolbase`: `import { useCollection, useRecord } from '@koolbase/js/react'`. A separate entry on purpose -- `import { Koolbase } from '@koolbase/js'` never loads React, and `react` is an optional peer dependency, so apps without React need nothing new.
- **One implementation.** The hooks move from `@koolbase/react-native` to `@koolbase/core/react` (not core's root entry), which both packages export. `@koolbase/react-native` exports `useCollection`, `useRecord`, `UseCollectionResult` and `UseRecordResult` exactly as before: no import changes.
- **Tested.** The hooks' first direct tests (loading, refresh, error, notFound, a changed query or id never showing the previous answer, unmount), and a check on the built packages that core and `@koolbase/js` never reach React, the React entries never reach React Native, and a 12.9.0 React Native app's imports still compile.

## 12.9.0

- **Storage: `publicUrlFor({ bucket, path, transform })`**, the CDN URL for a file in a public bucket using the project identity the SDK learned at bootstrap -- no `projectId` argument, as Flutter's `publicUrlFor`. While identity is unavailable (the first bootstrap has not completed) it throws `KoolbaseStorageProjectIdentityError` (code `project_identity_unavailable`) and nudges a background bootstrap refresh, so a later call in the same session succeeds.
- **Bootstrap at initialize**: `initialize` now fetches the bootstrap payload (flags, remote config, version policy, project identity) in the background, as the Flutter SDK does. It never blocks startup. Flags expose `projectId()` and `refresh()`.

## 12.8.0

- **Conditional writes.** `update(id, data, { expectedRevision })` and `delete(id, { expectedRevision })` apply only if the record still carries that revision; otherwise they throw `KoolbaseRevisionMismatchError`, as the Flutter SDK's `update` and `delete` do (`expected_revision` in the body and in the URL respectively). Without the option both behave exactly as before.
- **A write refused as stale refreshes the live lists.** On a revision mismatch the collection's open queries re-run (every one when the collection is not known), so a list already shows the newer data; the error is thrown unchanged.
- **Post-write refreshes run in the background**, as the Flutter SDK's do. 12.7.0 awaited them, so every write waited for every live list on its collection to reload before resolving.

## 12.7.0

- **Live lists refresh after a write.** Every open collection query (useCollection, KoolbaseCollectionController) re-runs after a successful insert, update, delete, upsert, batch or delete-where on its collection -- as the Flutter SDK's post-write refresh does. Silent (no `refreshing`), each query with its own filters, ordering and limit; a failure in one never stops the others. A delete of a record never read on this device refreshes every live query rather than guessing its collection. Until now a list kept what it loaded until the app was reloaded.

## 12.6.0

- **`useRecord` in `@koolbase/react-native`.** One record by id, as React state:
  `status` (`loading`, `loaded`, `notFound` or `error`), `record` and `refresh()`.
  `notFound` covers a missing id, a record that does not exist, one this user may not
  read (the API does not tell them apart), and a record from a different collection
  than the one asked for. A failed refresh keeps the record shown.
- `KoolbaseRecordController` in `@koolbase/core`: the same behaviour without React.

## 12.5.1

- `@koolbase/react-native` accepts `@react-native-async-storage/async-storage` 2.2 as well
  as 3.x, so it installs in an Expo SDK 57 app, which ships 2.2.0 (as does Expo Go, whose
  native module is fixed at that version). The SDK uses only `getItem`, `setItem`,
  `removeItem` and `getAllKeys`, which both provide.

## 12.5.0

- **`useCollection` in `@koolbase/react-native`.** A collection as React state:
  `status` (`loading`, `loaded` or `error`), `records`, `refresh()` and `loadMore()`,
  with `isFromCache`, `refreshing`, `loadingMore` and an exact `hasMore`. It shows the
  cached result first and replaces it when the server answers; a failed refresh keeps
  what is shown. Filters are equality only for now: `where: { field: value }`. Needs
  React 18 or later. If rows are added or removed on the server between pages, one can
  be skipped until `refresh()`, which reloads from the first page; none is shown twice.
- `KoolbaseCollectionController` in `@koolbase/core`: the same behaviour without React.
- `db.query(collection, { onRefresh })`: when a query is answered from the cache,
  `onRefresh` receives the server's result once the background refresh lands.
- Query cache keys no longer depend on the order of keys in the options: `{ a, b }` and
  `{ b, a }` share one cache entry. Entries cached by an earlier version are missed once
  and fetched again.

## 12.4.0

- **Analytics is now off by default.** Pass `analyticsEnabled: true` to `initialize` to
  send events. While it is off, `Koolbase.analytics` calls do nothing (the first logs how
  to turn it on), so apps that track events keep working. When it is on, the SDK also
  records `app_open`, `screen_view` and `session_end` automatically.
- `KoolbaseNetworkError.userMessage`: a short message that is safe to show to people
  ("We can't connect right now. Check your connection and try again."), alongside the
  detailed `message` for developers.

## 12.3.0

- `db.query(collection, { cache: 'network-only' })` skips the local cache and waits for
  the server; the result still refreshes the cache. For data changed by a Function, a
  server or another user.
- `db.invalidate(collection)` forgets this client's cached query results for a
  collection, so the next query waits for the server.
- Network failures throw `KoolbaseNetworkError` (still a `TypeError`), naming the host
  that could not be reached and, in a browser, the page's own address with a pointer to
  the project's Trusted Origins, instead of a bare "Failed to fetch".
- The browser adapter no longer warns about missing persistent storage outside a
  browser (Node, server rendering), where memory storage is expected.
