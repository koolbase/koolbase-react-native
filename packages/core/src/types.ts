import type { KbSortField, KbWhereNode } from './query-builder.js';

export interface KoolbaseConfig {
  /**
   * Host platform adapter. Defaults to React Native. A web package or a test
   * harness supplies its own; app code normally leaves this unset.
   */
  platform?: import('./platform.js').PlatformAdapter;
  publicKey: string;
  baseUrl: string;
  analyticsEnabled?: boolean;
  appVersion?: string;
  messagingEnabled?: boolean;
  /**
   * Optional custom storage adapter for persisting auth state. If omitted,
   * the SDK uses SecureAuthStorage backed by react-native-keychain (must
   * be installed). For Expo Go or custom secure backends, provide your
   * own KoolbaseAuthStorage implementation.
   */
  authStorage?: KoolbaseAuthStorage;

  /**
   * Per-request timeout in milliseconds for auth endpoints. Default 10000.
   * On timeout, fetch rejects with an AbortError. restoreSession() treats
   * this as Offline (preserves optimistic state).
   */
  authTimeout?: number;

  /**
   * Injectable fetch implementation. Defaults to the global fetch. Useful
   * for testing (mock fetch), corporate proxies, or instrumented HTTP.
   */
  fetch?: FetchLike;
}

// ─── Auth ──────────────────────────────────────────────────────────────────

/**
 * Where a user's profile photo is stored, when it is one of their files: a
 * path in one of the project's buckets. Read it like any stored file -- in
 * one of the project's image presets, and signed when the bucket is private:
 * `storage.getDownloadUrl({ bucket, path, preset: 'thumb' })`.
 */
export interface KoolbaseAvatarFile {
  bucket: string;
  path: string;
}

export interface KoolbaseUser {
  id: string;
  email: string;
  phoneNumber?: string;
  phoneVerified?: boolean;
  fullName?: string;
  /**
   * The photo's address: set by updateProfile's avatarUrl, or following
   * `avatar` -- a public bucket's permanent link, absent for a private one.
   */
  avatarUrl?: string;
  /** Where the photo is stored, when it is one of the user's files. */
  avatar?: KoolbaseAvatarFile;
  verified: boolean;
  createdAt: string;
  /**
   * The trusted claims this user may read about themselves -- a role, an
   * organisation -- only the keys the project's owner made readable by the
   * user. Absent when there are none. Set by the server; a changed role
   * arrives on the next refresh or getCurrentUser().
   */
  claims?: Record<string, unknown>;
}

export interface KoolbaseSession {
  accessToken: string;
  refreshToken: string;
  /** ISO 8601 timestamp when accessToken expires; from server response. */
  expiresAt: string;
  user: KoolbaseUser;
}

/**
 * Abstract storage interface for persisting authentication state.
 *
 * The SDK ships with SecureAuthStorage (react-native-keychain) as the
 * default. Apps with custom requirements — Expo Go (where keychain is
 * unavailable), compliant encryption layers, or in-memory test mocks —
 * can implement this interface and inject it via KoolbaseConfig.authStorage.
 */
/**
 * What resendVerificationEmail() answers with.
 *
 * alreadyVerified is not an error: calling it for a verified account is a
 * no-op that says so, which is what a "resend" button needs when the user
 * verified in another tab.
 *
 * cooldownUntil is when the next send becomes possible. The server throttles
 * sends, and a countdown is a better answer to a user than a bare refusal.
 */
/**
 * What register() answers with.
 *
 * A discriminated union rather than a nullable session, because registration
 * succeeding and authentication succeeding are different outcomes and an app
 * must handle both. A project with require_verified_contact on creates the
 * account and issues no session — the server returns 201 with
 * verification_required, deliberately not an error, since reporting failure
 * for a signup that worked is worse than either alternative.
 *
 * Until 10.x this was typed as the user alone, and the SDK built a session
 * from a response that had no tokens: currentUser returned someone whose
 * every request went out as `Bearer undefined`. A nullable session would
 * have let an app read result.user and reproduce that at one remove, so the
 * status is the only way in.
 */
export type SignUpResult =
  | {
      status: 'authenticated';
      user: KoolbaseUser;
      session: KoolbaseSession;
    }
  | {
      status: 'verification_required';
      user: KoolbaseUser;
      session: null;
    };

/**
 * One active session — somewhere the user is signed in.
 *
 * Token hashes are never included; the server excludes them deliberately.
 */
export interface KoolbaseSessionInfo {
  id: string;
  /** Where it signed in from, when the server captured it. */
  ip?: string;
  /** What signed in. A browser sets this; native SDKs send their own. */
  userAgent?: string;
  /** A per-install label, where the SDK supplied one. */
  deviceLabel?: string;
  createdAt: string;
  expiresAt: string;
  /**
   * True for the session making the request.
   *
   * A device list needs this: without it a user cannot tell which row is the
   * phone in their hand, and "sign out everywhere else" has nothing to
   * exclude.
   */
  isCurrent: boolean;
  /**
   * The device, named for a person: "Chrome on macOS", "iOS 18.1".
   * "Unknown device" from an API that does not name it.
   */
  device: string;
  /** When the device last used this session (its last renewal). */
  lastActiveAt: string;
  /** When its owner last signed in on it. */
  signedInAt: string;
}

/**
 * One thing that happened to this account.
 *
 * The server sanitizes these: `eventData` carries only the fields allowed
 * for that event type, so a lockout can say which address was attempted
 * while a successful login carries nothing extra.
 */
export interface KoolbaseAuditEvent {
  id: string;
  /**
   * What happened. One of: auth.login.success, auth.login.failed,
   * auth.account.locked, auth.account.unlocked, auth.session.created,
   * auth.session.refreshed, auth.session.revoked, auth.password.changed,
   * auth.user.verified.
   *
   * A string rather than a union: the server may add one, and an app that
   * stops compiling because it did would be worse than one that shows an
   * event it does not recognise.
   */
  eventType: string;
  occurredAt: string;
  ip?: string;
  userAgent?: string;
  /** Whatever that event type is allowed to carry. Often empty. */
  eventData: Record<string, unknown>;
}

/** A page of audit events, and how many there are in total. */
export interface KoolbaseAuditPage {
  events: KoolbaseAuditEvent[];
  /** Across all pages, so an app knows whether to offer "show more". */
  total: number;
  limit: number;
  offset: number;
}

/** One person in the app, as an app admin sees them. */
export interface KoolbaseMember {
  id: string;
  email: string;
  fullName?: string;
  avatarUrl?: string;
  /** `invited` has not signed in yet. */
  status: 'active' | 'invited' | 'disabled';
  /** An app admin: only the project owner can disable them or change their roles. */
  isAdmin: boolean;
  /** The claims the project marked as ones app admins can give. Others are never sent. */
  roles: Record<string, unknown>;
  /** Pass back to `admin.setRoles` as `expectedVersion`. */
  version: number;
  joinedAt: string;
  lastSeenAt?: string;
}

/** A page of members, with the total across all pages. */
export interface KoolbaseMemberPage {
  members: KoolbaseMember[];
  total: number;
}

/** A role an app admin may give, with how many people hold it. */
export interface KoolbaseAssignableRole {
  key: string;
  valueType: string;
  /** The only values allowed, when the project limited them; empty otherwise. */
  allowedValues: string[];
  description?: string;
  holders: number;
  /** For each value, how many people hold it. */
  values: Record<string, number>;
}

/** What `admin.setRoles` leaves: the roles now, and the version to pass next time. */
export interface KoolbaseMemberRoles {
  id: string;
  roles: Record<string, unknown>;
  version: number;
}

export interface ResendVerificationResult {
  alreadyVerified: boolean;
  /** When the link in the email stops working. Null when nothing was sent. */
  expiresAt: Date | null;
  /** When another send becomes possible. Null when nothing was sent. */
  cooldownUntil: Date | null;
}

export interface KoolbaseAuthStorage {
  saveSession(session: KoolbaseSession): Promise<void>;
  readSession(): Promise<KoolbaseSession | null>;
  clear(): Promise<void>;
  /**
   * Remember me: where the next sign-in's session lives, told before it is
   * saved. `true`: as long as the storage keeps anything; `false`: until the
   * tab or browser closes. Optional -- a storage without it (a keychain, the
   * memory one, an app's own) keeps every session as it always has.
   */
  setRemember?(remember: boolean): Promise<void>;
}

/**
 * Result of KoolbaseAuth.restoreSession(). Apps should branch on this:
 * - NoSession  → show login screen
 * - Restored   → show authenticated UI
 * - Expired    → show login screen with "session expired" message
 * - Offline    → show authenticated UI optimistically; API calls will
 *                fail until network is reachable
 */
export enum RestoreResult {
  NoSession = 'no_session',
  Restored = 'restored',
  Expired = 'expired',
  Offline = 'offline',
}

/**
 * Callback invoked when authentication state changes. Receives the
 * current user, or null when signed out. Listeners fire on login,
 * register, refresh, session restoration, logout, setSession, and
 * linkPhone. Errors thrown from a listener are swallowed so one
 * broken listener cannot break propagation to others.
 */
export type AuthStateListener = (user: KoolbaseUser | null) => void;

/**
 * Why the last session ended (#104): the person signed out, or the session
 * ended on its own -- revoked, expired past renewal, signed out elsewhere.
 * An app tells them apart to say "You were signed out" only when they did
 * not ask to be.
 */
export type SignOutReason = 'signed_out' | 'session_ended';

/**
 * Drop-in replacement for the global `fetch` function. Inject via
 * KoolbaseConfig.fetch for testing (mock fetch), proxying, or
 * monitoring. Matches the standard fetch signature.
 */
export type FetchLike = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

export interface RegisterParams {
  email: string;
  password: string;
  fullName?: string;
}

export interface LoginParams {
  email: string;
  password: string;
  /**
   * Whether this sign-in outlasts the browser (Remember me). Omitted: it
   * does, as always. `false`: the session is kept for this tab only, and
   * ends when it closes -- where the storage can tell the two apart (the
   * browser's, in @koolbase/js; a keychain always keeps it).
   */
  remember?: boolean;
}

export interface SendOtpParams {
  phoneNumber: string;
}

export interface VerifyOtpParams {
  phoneNumber: string;
  code: string;
  /**
   * Whether this sign-in outlasts the browser (Remember me). Omitted: it
   * does, as always. `false`: the session is kept for this tab only, and
   * ends when it closes -- where the storage can tell the two apart (the
   * browser's, in @koolbase/js; a keychain always keeps it).
   */
  remember?: boolean;
}

export interface LinkPhoneParams {
  phoneNumber: string;
  code: string;
}

export interface OtpSendResult {
  expiresAt: string;
}

export interface PhoneVerifyResult {
  session: KoolbaseSession;
  isNewUser: boolean;
}


// ─── Database ──────────────────────────────────────────────────────────────

export interface KoolbaseRecord {
  id: string;
  collection?: string;
  createdBy?: string;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;

  /**
   * Advanced by the server on every write.
   *
   * Pass it back on an update or delete to apply the change only if nothing
   * else has touched the record since — the difference between overwriting
   * someone else's change and being told about it.
   *
   * Undefined for records from a server that predates revisions, and for
   * records cached by an earlier version of this SDK.
   */
  revision?: number;
}

/**
 * A search over the fields it names, on the server (#160): records whose
 * text fields contain `text`, ignoring case, inside the read rule and the
 * filters and before the page -- so `total` and every page are of the
 * matches. A Choice field is searched by its labels: `values` are the stored
 * values whose label contains the text, `listed` every value the field
 * declares (the server checks both against the declaration); a stored value
 * not declared matches as itself. Empty `text` is no search.
 */
export interface FieldSearch {
  text: string;
  /** Declared Text or Long text fields (any field, on a collection that declares none). */
  fields?: string[];
  /** Declared Choice fields, by their labels. */
  choices?: ChoiceSearch[];
}

/** One Choice field in a [FieldSearch]. */
export interface ChoiceSearch {
  field: string;
  /** The stored values whose label contains the search text. */
  values: string[];
  /** Every value the field declares. */
  listed: string[];
}

export interface QueryOptions {
  filters?: Record<string, unknown>;
  limit?: number;
  offset?: number;
  orderBy?: string;
  orderDesc?: boolean;
  populate?: string[];
  /** A search over the fields it names, on the server (#160). Empty text: none. */
  fieldSearch?: FieldSearch;
  /**
   * The typed query (#165): a where tree (KbWhere), a sort (KbSort, up to
   * 3 fields) and the IANA zone its relative times resolve in -- the
   * device's own unless named. Not combined with filters, orderBy or
   * orderDesc: use one or the other.
   */
  where?: KbWhereNode;
  sort?: KbSortField[];
  timezone?: string;
  /**
   * How to read: 'default' is cache-first, refreshed in the background;
   * 'network-only' skips the cache and waits for the server (the result still
   * refreshes the cache). Use 'network-only' after a write this client did not
   * make, by a Function or another user, when you need the server's state now.
   */
  cache?: 'default' | 'network-only';
  /**
   * Called once with the server's result when a cache hit's background
   * refresh lands, so a screen showing the cached result can show the fresh
   * one. Not called on a cache miss (the awaited result is already the
   * server's) or when the refresh fails. Not part of the query's identity.
   */
  onRefresh?: (result: QueryResult) => void;
}

export interface QueryResult {
  records: KoolbaseRecord[];
  total: number;
  isFromCache?: boolean;
}

export interface UpsertResult {
  record: KoolbaseRecord;
  created: boolean;
}

/**
 * The 9.1.x queue entry shape. Superseded: the observable queue API returns
 * the PendingWrite from './pending-write.js'; this shape survives only for
 * migrateLegacyQueue, which drains the old storage key on first sync.
 * No longer part of the public surface as of 9.2.0.
 */
export interface LegacyPendingWrite {
  id: string;
  type: 'insert' | 'update' | 'delete';
  collection?: string;
  recordId?: string;
  data?: Record<string, unknown>;
  retries: number;
  createdAt: string;
}

// ─── Vectors ───────────────────────────────────────────────────────────────

/**
 * A stored vector retrieved by `KoolbaseDatabase.getVector()`. The `vector`
 * field carries the float values exactly as stored on the server; the
 * `recordId` + `fieldName` pair identifies which slot they came from.
 */
export interface KoolbaseVector {
  recordId: string;
  fieldName: string;
  vector: number[];
  /** ISO 8601 timestamp from the server. */
  createdAt: string;
  /** ISO 8601 timestamp from the server. */
  updatedAt: string;
}

/**
 * Retrieval strategy for `KoolbaseDatabase.searchSemantic()`.
 *
 * - `'semantic'` (default) — pure vector search via HNSW on cosine
 *   distance. Best for fuzzy / conceptual queries where exact term
 *   match isn't required.
 * - `'lexical'` — pure BM25 over the field's source text (Postgres
 *   `ts_rank_cd`). Best for exact terms, codes, names, acronyms.
 * - `'hybrid'` — vector + lexical fused with reciprocal rank fusion
 *   (k=60). Generally the strongest default for production search.
 */
export type SearchMode = 'semantic' | 'lexical' | 'hybrid';

/**
 * One ranked hit from `KoolbaseDatabase.searchSemantic()`. `record` is
 * the full record (same wire shape as a record returned by query/get).
 * `distance` is the cosine distance between the query vector and the
 * stored vector — lower means more similar. Range: 0 (identical
 * direction) to 2 (opposite direction).
 */
export interface KoolbaseSemanticHit {
  record: KoolbaseRecord;
  distance: number;
}

/**
 * Result of `KoolbaseDatabase.searchSemantic()`. `hits` is the ranked
 * list of nearest neighbors (best match first); `total` is the count of
 * hits returned (matches `hits.length` in v1 — preserved as a separate
 * field for future pagination).
 */
export interface SemanticSearchResult {
  hits: KoolbaseSemanticHit[];
  total: number;
}

// ─── Storage ───────────────────────────────────────────────────────────────

// ─── Storage ───────────────────────────────────────────────────────────────

export interface UploadOptions {
  bucket: string;
  path: string;
  /**
   * The bytes to upload, in whichever form the host produces them.
   *
   * A browser gives you a `File` from an `<input type="file">` or a `Blob`
   * you built; pass it directly. React Native gives you a local URI from an
   * image picker or the file system; pass `{ uri, name, type }` and the SDK
   * resolves it. A Blob already carries its own content type, so `type` is
   * only needed for the URI form.
   */
  file: Blob | { uri: string; name: string; type: string };
  /**
   * If `false` (default in v5+), an upload to a path where an object
   * already exists is rejected with `KoolbaseStorageConflictError`. Pass
   * `true` to silently replace the existing object.
   */
  overwrite?: boolean;
  /**
   * User-defined key/value metadata to attach to the object at confirm
   * time. Optional — when omitted, the object stores empty metadata `{}`.
   *
   * Subject to server-side validation (≤50 keys, ≤8KB total, keys 1–64
   * chars matching `[a-z0-9_]+`, values ≤1024 chars, leading underscore
   * reserved); violations throw `KoolbaseStorageMetadataInvalidError`.
   *
   * On the `overwrite: true` path, metadata REPLACES any prior metadata
   * at this path (matches GCS semantics — a new upload at a path
   * produces a new object, not a patch of the old). Use `updateMetadata`
   * for post-upload merge changes.
   */
  metadata?: Record<string, string>;
  /**
   * Called as the upload goes: `percent` is 0 to 100 of the bytes sent;
   * `progress` says where the upload is (uploading, verifying, completed,
   * ...). For a cancellable upload use `KoolbaseStorage.startUpload`.
   */
  onProgress?: (percent: number, progress: import('./storage-transfer.js').KoolbaseUploadProgress) => void;
  /**
   * Aborting this signal cancels the upload, if the server has not begun
   * checking it yet; the upload then rejects with
   * `KoolbaseUploadCancelledError`.
   */
  signal?: AbortSignal;
}

/**
 * A stored object's server-side metadata. Field names are camelCase here
 * even though the wire format is snake_case — the SDK maps for you.
 */
export interface KoolbaseObject {
  id: string;
  projectId: string;
  bucketId: string;
  /**
   * Name of the physical R2 bucket holding this object's bytes
   * (Gap #2). `'koolbase-storage-public'` means the object has a
   * stable CDN URL — construct it with
   * `KoolbaseStorage.publicUrlForObject(obj, bucket)`. Anything else
   * (typically `'koolbase-storage'`) means the object is in private
   * storage and reads go through {@link KoolbaseStorage.getDownloadUrl},
   * which returns a 1-hour presigned URL.
   */
  r2Bucket: string;
  userId: string | null;
  path: string;
  size: number;
  contentType: string | null;
  /**
   * User-defined key/value metadata attached to this object. Always
   * non-null — empty object when no metadata has been set (the server
   * returns `{}` rather than `null` so callers can treat it as a
   * guaranteed object without null checks). Set on upload via
   * `upload({ metadata })` or mutated post-upload via `updateMetadata`.
   */
  metadata: Record<string, string>;
  /** ISO 8601 timestamp from the server. */
  createdAt: string;
  /** ISO 8601 timestamp from the server. */
  updatedAt: string;
}

/**
 * One entry in an object's version timeline. Covers both the current
 * row (when {@link isCurrent} is true) and every history row, including
 * soft-delete markers (when {@link isDeleteMarker} is true — size 0, no
 * fetchable bytes). Returned from {@link KoolbaseStorage.listVersions}
 * and {@link KoolbaseStorage.getVersion}; the underlying bytes are
 * downloadable via {@link KoolbaseStorage.getDownloadUrl} with the
 * `versionId` argument.
 *
 * `versionId` may be null only on legacy rows uploaded before versioning
 * was enabled on the bucket — for those, {@link isCurrent} is true and
 * the row carries no history identity yet (gets backfilled on the next
 * overwrite).
 */
export interface KoolbaseObjectVersion {
  versionId: string | null;
  path: string;
  size: number;
  contentType: string | null;
  etag: string | null;
  metadata: Record<string, string>;
  r2Bucket: string;
  userId: string | null;
  /**
   * True for a tombstone row recording a soft-delete event. Size is 0
   * and there are no R2 bytes — treat as "the path was deleted at this
   * time" rather than fetchable content.
   */
  isDeleteMarker: boolean;
  /**
   * True for the row that currently lives in `storage_objects` (i.e.
   * what a no-versionId download returns). False for everything in
   * `storage_object_versions`.
   */
  isCurrent: boolean;
  /**
   * For the current row this is the time the current version became
   * current (overwrite or upload time). For history rows it's the time
   * the version was originally uploaded.
   */
  createdAt: string;
}

/**
 * Result of a successful `KoolbaseStorage.upload()` call.
 */
export interface UploadResult {
  object: KoolbaseObject;
  downloadUrl: string;
}

// ─── Realtime ──────────────────────────────────────────────────────────────

export interface RealtimeEvent {
  type: 'created' | 'updated' | 'deleted';
  collection: string;
  record?: KoolbaseRecord; // absent on delete
  recordId?: string;       // present on delete
}

export type RealtimeCallback = (event: RealtimeEvent) => void;

// ─── Feature Flags / Config ────────────────────────────────────────────────

export interface BootstrapPayload {
  payload_version: string;
  /** The project this public key belongs to: storage's publicUrlFor builds CDN
   *  URLs with it. Absent from servers that predate identity metadata. */
  project_id?: string;
  flags: Record<string, {
    enabled: boolean;
    rollout_percentage: number;
    kill_switch: boolean;
  }>;
  config: Record<string, unknown>;
  version: {
    min_version: string;
    latest_version: string;
    force_update: boolean;
    update_message: string;
    /** The store page set in the dashboard for this app's platform (API, Nov 2026). */
    store_url?: string;
  };
}

export type VersionStatus = 'up_to_date' | 'soft_update' | 'force_update';

export interface VersionCheckResult {
  status: VersionStatus;
  message: string;
  latestVersion: string;
  /**
   * Where to send the person to update: the store page set in the dashboard's
   * version policy for this platform. Absent when up to date, or when no
   * store page was set.
   */
  storeUrl?: string;
}

// ─── Functions ─────────────────────────────────────────────────────────────

export enum FunctionRuntime {
  Deno = 'deno',
  Dart = 'dart',
}

export interface DeployOptions {
  name: string;
  code: string;
  runtime?: FunctionRuntime;
  timeoutMs?: number;
}

export interface DeployResult {
  id: string;
  name: string;
  runtime: string;
  version: number;
  isActive: boolean;
  timeoutMs: number;
  lastDeployedAt: string | null;
}

export interface FunctionInvokeResult {
  statusCode: number;
  data: Record<string, unknown> | null;
  success: boolean;
}

/**
 * Apple's optional full-name structure returned only on a user's FIRST
 * Sign in with Apple. Both fields nullable; subsequent sign-ins omit
 * this entirely.
 *
 * Pass to `KoolbaseAuth.signInWithApple` only on first sign-in. The
 * server persists at link time and ignores on subsequent sign-ins
 * (matches Apple's documented contract).
 */
export interface AppleFullName {
  givenName?: string;
  familyName?: string;
}

/**
 * Parameters for `KoolbaseAuth.signInWithApple`. The SDK is
 * library-agnostic — `identityToken` should come from any native
 * Apple Sign-In package (e.g. `@invertase/react-native-apple-authentication`).
 */
export interface SignInWithAppleParams {
  identityToken: string;
  nonce?: string;
  /**
   * Whether this sign-in outlasts the browser (Remember me). Omitted: it
   * does, as always. `false`: the session is kept for this tab only, and
   * ends when it closes -- where the storage can tell the two apart (the
   * browser's, in @koolbase/js; a keychain always keeps it).
   */
  remember?: boolean;
  fullName?: AppleFullName;
  /** The credential's authorization code: the server exchanges it for the
   *  token it revokes when the account is deleted, as Apple asks. */
  authorizationCode?: string;
  /** 'web' when the code came from Apple's web sign-in (the services id). */
  client?: 'web';
}

/**
 * Parameters for `KoolbaseAuth.signInWithGoogle`. The SDK is
 * library-agnostic — `idToken` should come from any native Google
 * Sign-In package (e.g. `@react-native-google-signin/google-signin`).
 *
 * Unlike Apple, Google embeds the user's name and email in the idToken
 * itself, so no separate `fullName` parameter is needed.
 */
export interface SignInWithGoogleParams {
  idToken: string;
  nonce?: string;
  /**
   * Whether this sign-in outlasts the browser (Remember me). Omitted: it
   * does, as always. `false`: the session is kept for this tab only, and
   * ends when it closes -- where the storage can tell the two apart (the
   * browser's, in @koolbase/js; a keychain always keeps it).
   */
  remember?: boolean;
}

export type BatchOp =
  | { type: 'insert'; collection: string; data: Record<string, unknown> }
  | {
      type: 'update';
      recordId: string;
      data: Record<string, unknown>;
      /** Conditional: applies only if the record still carries this revision; a mismatch rolls back the whole batch. */
      expectedRevision?: number;
    }
  | {
      type: 'delete';
      recordId: string;
      /** Conditional, as update's (needs the API with conditional batch deletes). */
      expectedRevision?: number;
    }
  | {
      type: 'upsert';
      collection: string;
      match: Record<string, unknown>;
      data: Record<string, unknown>;
    };

/**
 * Factory helpers for constructing batch operations. Same shape as
 * Flutter's `KoolbaseBatchOp.insert(...)` etc., so the mental model
 * transfers between platforms.
 */
export const BatchOp = {
  insert: (
    collection: string,
    data: Record<string, unknown>,
  ): BatchOp => ({ type: 'insert', collection, data }),
  update: (
    recordId: string,
    data: Record<string, unknown>,
    opts?: { expectedRevision?: number },
  ): BatchOp => ({
    type: 'update',
    recordId,
    data,
    ...(opts?.expectedRevision !== undefined ? { expectedRevision: opts.expectedRevision } : {}),
  }),
  delete: (recordId: string, opts?: { expectedRevision?: number }): BatchOp => ({
    type: 'delete',
    recordId,
    ...(opts?.expectedRevision !== undefined ? { expectedRevision: opts.expectedRevision } : {}),
  }),
  upsert: (
    collection: string,
    opts: { match: Record<string, unknown>; data: Record<string, unknown> },
  ): BatchOp => ({
    type: 'upsert',
    collection,
    match: opts.match,
    data: opts.data,
  }),
};

/**
 * Options for a write that must run exactly once (E4a).
 *
 * `idempotencyKey`: 16 to 128 letters, digits, `_` or `-`, one per logical
 * write and the same on every retry of it. The server runs the write once;
 * a retry gets the original answer, and the same key with a different write
 * is refused with `idempotency_key_reused`.
 */
export interface KeyedWriteOptions {
  idempotencyKey?: string;
}

/**
 * What a keyed `mutate` returned (E4a).
 *
 * On a first run, `results` holds each operation's result. On a retry the
 * server already ran, `replayed` is true and `outcome` holds what the
 * original write did (each record as that write left it) while `current`
 * holds each record as it is now -- never merged. A record the caller can no
 * longer read comes back as `{ $id, readable: false }`, with no values.
 */
export interface MutationResult {
  replayed: boolean;
  results?: BatchResult[];
  outcome?: Array<{
    type: string;
    collection?: string;
    id?: string;
    revisionBefore?: number;
    revisionAfter?: number;
    created?: boolean;
    record?: Record<string, unknown>;
  }>;
  current?: Array<Record<string, unknown> | null>;
  valuesOmitted?: boolean;
}

export interface BatchResult {
  type: string;
  record?: KoolbaseRecord;
  /** For upsert: true if a new record was inserted, false if one was updated. */
  created?: boolean;
  /** True for a successful delete. */
  deleted?: boolean;
}


// === Image Transformations ===============================================
// Served via Cloudflare's /cdn-cgi/image/ URL prefix. The koolbase.com zone
// gets 5,000 free unique transforms/month; beyond that, new transforms
// return 9422 at the edge until the next billing cycle.

export type KoolbaseImageFormat = 'auto' | 'webp' | 'avif' | 'jpeg' | 'png';

export type KoolbaseImageFit =
  | 'scale-down'
  | 'contain'
  | 'cover'
  | 'crop'
  | 'pad';

export type KoolbaseImageGravity =
  | 'auto'
  | 'center'
  | 'top'
  | 'bottom'
  | 'left'
  | 'right'
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right';

/**
 * Image-transformation options for `KoolbaseStorage.publicUrl` and
 * `KoolbaseStorage.publicUrlForObject`. Each field maps to one Cloudflare
 * Image Transformations parameter; unset fields are omitted.
 *
 * All numeric inputs are clamped silently to Cloudflare-supported ranges
 * (width/height 1-2000, quality 1-100, dpr 1-3) so a stray `width: 99999`
 * can't trigger error 9422 at the edge.
 *
 * @example
 * const url = KoolbaseStorage.publicUrl({
 *   projectId: pid, bucket: 'avatars', path: 'user.jpg',
 *   transform: { width: 400, height: 400, format: 'webp', quality: 80, fit: 'cover' },
 * });
 */
export interface KoolbaseImageTransform {
  /** Output width in pixels. Clamped to 1-2000. */
  width?: number;
  /** Output height in pixels. Clamped to 1-2000. */
  height?: number;
  /** Output format. `auto` negotiates based on the request's `Accept` header. */
  format?: KoolbaseImageFormat;
  /** Quality 1-100. Clamped. Has no effect on lossless formats (`png`). */
  quality?: number;
  /** Resize mode when both width and height are specified. */
  fit?: KoolbaseImageFit;
  /** Device pixel ratio multiplier. Clamped to 1-3. */
  dpr?: number;
  /** Crop anchor. Use with `fit: 'cover'` or `fit: 'crop'`. */
  gravity?: KoolbaseImageGravity;
}
