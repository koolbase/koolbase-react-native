import type { KbWhereNode } from './query-builder.js';
import { sessionFetch } from './network.js';
import { refreshCollectionQueries } from './query-refresh.js';
import { KoolbaseRevisionMismatchError } from './database-errors.js';
import {
  KoolbaseError,
  KoolbaseOfflineBaselineUnavailableError,
  KoolbaseUnauthenticatedError,
} from './errors.js';
import { cacheRecord, getCachedRecord, removeCachedRecord } from './cache-store.js';
import {
  readOfflineState,
  mutateOfflineState,
  queueWrite,
  QueuedConflict,
  rebaseHeldWrites,
  onOfflineStateChange,
} from './offline-state.js';
import { removeFromCachedQueries, updateInCachedQueries } from './cache-store.js';
import {
  KoolbaseAggregateAccounting,
  KoolbaseAggregateRequest,
  KoolbaseAggregateResult,
  KoolbaseDerivedValue,
  KoolbasePeriods,
} from './aggregate.js';
import { KoolbaseConflict, ConflictResolver } from './conflict.js';
import { PendingWrite, toPendingWrite } from './pending-write.js';
import {
  KoolbaseConfig,
  KoolbaseRecord,
  QueryOptions,
  QueryResult,
  UpsertResult,
  BatchOp,
  BatchResult,
  KeyedWriteOptions,
  MutationResult,
  KoolbaseVector,
  SemanticSearchResult,
  SearchMode,
} from './types.js';
import {
  getCached,
  setCached,
  invalidateCache,
  optimisticallyInsert,
  hashQuery,
} from './cache-store.js';
import { SyncEngine } from './sync-engine.js';
import { recordFromWire } from './record.js';
import { koolbaseDataError, KoolbaseDataError } from './database-errors.js';
import { deviceZone, isTypedQuery } from './query-builder.js';

/** The headers a keyed write sends (E4a); none without a key. */
function keyHeaders(options: KeyedWriteOptions): Record<string, string> | undefined {
  return options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : undefined;
}

function generateWriteId(): string {
  return 'local_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}
// Record ids are UUIDs from birth: the server honors a caller-supplied UUID id,
// so the optimistic identity and the server identity are the same string and
// chained offline writes need no remapping on replay. Write ids (above) stay
// local_-prefixed — they are idempotency keys, never addresses.
function generateRecordId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function batchOpToWire(op: BatchOp): Record<string, unknown> {
  switch (op.type) {
    case 'insert':
      return { type: 'insert', collection: op.collection, data: op.data };
    case 'update':
      return {
        type: 'update',
        record_id: op.recordId,
        data: op.data,
        ...(op.expectedRevision !== undefined ? { expected_revision: op.expectedRevision } : {}),
      };
    case 'delete':
      return {
        type: 'delete',
        record_id: op.recordId,
        ...(op.expectedRevision !== undefined ? { expected_revision: op.expectedRevision } : {}),
      };
    case 'upsert':
      return {
        type: 'upsert',
        collection: op.collection,
        match: op.match,
        data: op.data,
      };
  }
}

export class KoolbaseDatabase {
  private config: KoolbaseConfig;
  private getUserId: () => string | null;
  private getToken: () => Promise<string | null>;
  /**
   * Called when the server rejects the caller's credentials.
   *
   * A session stops working for the whole SDK at once, so it is cleared before
   * the error reaches the caller — otherwise the app keeps believing it is
   * signed in and every subsequent call fails the same way, with no path back
   * to login.
   */
  private onSessionExpired?: () => Promise<void>;
  private syncEngine: SyncEngine;

  constructor(
    config: KoolbaseConfig,
    getUserId: () => string | null,
    getToken: () => Promise<string | null>,
    onSessionExpired?: () => Promise<void>,
  ) {
    this.config = config;
    this.getUserId = getUserId;
    this.getToken = getToken;
    this.onSessionExpired = onSessionExpired;
    this.syncEngine = new SyncEngine(
      config,
      getUserId,
      getToken,
      undefined,
      onSessionExpired,
    );
    this.syncEngine.start();
  }

  // getUserId is kept only for local cache keys / offline metadata; request
  // identity now comes solely from the verified access token.
  private async buildHeaders(): Promise<Record<string, string>> {
    const token = await this.getToken();
    return {
      'Content-Type': 'application/json',
      'x-api-key': this.config.publicKey,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<T> {
    const res = await sessionFetch(`${this.config.baseUrl}${path}`, {
      method,
      headers: { ...(await this.buildHeaders()), ...(extraHeaders ?? {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    // A 204 carries no body, and some error responses carry none either.
    // Parsing unconditionally would throw before the status was ever checked,
    // which is why delete was written to bypass this path — and why its errors
    // went unreported.
    const text = await res.text();
    let data: unknown = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        // Leave data null: a body that is not JSON is not more informative than
        // the status, and failing to parse it must not mask the status.
      }
    }
    if (!res.ok) {
      const err = koolbaseDataError(
        res.status,
        (data as Record<string, unknown>) ?? {},
        `Request failed: ${res.status}`
      );
      if (err instanceof KoolbaseUnauthenticatedError) {
        await this.onSessionExpired?.();
      }
      throw err;
    }
    return data as T;
  }

  /**
   * Like [request], but returns the status alongside the body.
   *
   * Several operations need it — upsert distinguishes create from update by a
   * 201, batch reports per-operation outcomes — and needing it was why they
   * hand-rolled their own fetch, each mapping errors slightly differently and
   * none of them clearing a rejected session. One path, two shapes of result.
   */
  private async requestWithStatus<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>
  ): Promise<{ status: number; data: T }> {
    const res = await sessionFetch(`${this.config.baseUrl}${path}`, {
      method,
      headers: { ...(await this.buildHeaders()), ...(extraHeaders ?? {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: unknown = null;
    if (text.length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        // Not JSON: the status is more informative than an unparseable body,
        // and failing to parse must not mask it.
      }
    }
    if (!res.ok) {
      const err = koolbaseDataError(
        res.status,
        (data as Record<string, unknown>) ?? {},
        `Request failed: ${res.status}`
      );
      if (err instanceof KoolbaseUnauthenticatedError) {
        await this.onSessionExpired?.();
      }
      throw err;
    }
    return { status: res.status, data: data as T };
  }

  // ─── Query (cache-first) ───────────────────────────────────────────────────

  private async runQuery(
    collection: string,
    options: QueryOptions
  ): Promise<QueryResult> {
    // One language per request (#165): the server refuses both.
    const typed = isTypedQuery(options);
    if (typed && (Object.keys(options.filters ?? {}).length > 0 || options.orderBy || options.orderDesc)) {
      throw new TypeError('where, sort and timezone are not combined with filters, orderBy or orderDesc: use one or the other');
    }
    const raw = await this.request<{ records: Record<string, unknown>[]; total: number }>(
      'POST',
      '/v1/sdk/db/query',
      {
        collection,
        ...(typed
          ? {}
          : { filters: options.filters ?? {}, order_by: options.orderBy, order_desc: options.orderDesc ?? false }),
        limit: options.limit ?? 20,
        offset: options.offset ?? 0,
        ...(options.where ? { where: options.where } : {}),
        ...(options.sort && options.sort.length > 0 ? { sort: options.sort } : {}),
        ...(options.timezone ? { timezone: options.timezone } : {}),
        populate: options.populate ?? [],
        // #160: only with text to search; the server checks the rest.
        ...(options.fieldSearch && options.fieldSearch.text.trim() !== ''
          ? {
              field_search: {
                text: options.fieldSearch.text,
                fields: options.fieldSearch.fields ?? [],
                choices: options.fieldSearch.choices ?? [],
              },
            }
          : {}),
      }
    );
    const records = raw.records.map(recordFromWire);
    // Individually, as well as under the query key. The query cache answers
    // "what did this query return"; the record cache answers "what is the
    // latest copy of this record" — and an offline mutation composes against
    // the second. Without this, listing records and editing one, the most
    // ordinary flow there is, would have no baseline and be refused.
    //
    // Only the top-level records. Populated relations arrive embedded rather
    // than fetched in their own right, and caching them as if they were would
    // risk storing a shape that is not the whole record.
    const userId = this.getUserId() ?? 'anonymous';
    await Promise.all(
      records.map((r) =>
        r.collection
          ? cacheRecord(userId, r.collection, r.id, r.data, r.revision)
          : Promise.resolve()
      )
    );
    return { records, total: raw.total };
  }

  /**
   * Query records, cache-first (stale-while-revalidate).
   *
   * A cache hit is returned immediately with `isFromCache: true`, and a
   * background refresh updates the cache for the next call — so a repeat
   * query converges on the server's state one call behind it. Only a cache
   * miss awaits the network (`isFromCache: false`).
   *
   * Two consequences worth designing for: results can be one refresh stale,
   * even online — re-query if you need convergence after a known write; and
   * background refresh failures are swallowed by design (the cached result
   * has already been returned), so a dead network looks identical to a slow
   * refresh. Check `isFromCache` when the difference matters.
   *
   * The cache is per-user and persisted; it doubles as the offline baseline
   * store for `update`/`delete`.
   */
  async query(
    collection: string,
    options: QueryOptions = {}
  ): Promise<QueryResult> {
    const userId = this.getUserId() ?? 'anonymous';
    // The cache policy is how to read, not what to read: it stays out of the
    // query's identity, so both policies share one cache entry. onRefresh is
    // who to tell, not what to read, so it stays out the same way.
    const { cache: cachePolicy, onRefresh, ...queryOptions } = options;
    // #165: a typed query carries the device's zone unless it names one --
    // resolved before the hash, so the zone is part of its identity.
    if (isTypedQuery(queryOptions) && !queryOptions.timezone) {
      const zone = deviceZone();
      if (zone) queryOptions.timezone = zone;
    }
    const queryHash = hashQuery(collection, queryOptions as Record<string, unknown>);

    // A search's answer is the server's (#160): never served from the cache,
    // and not kept there -- one entry per search typed would pile up.
    if (queryOptions.fieldSearch && queryOptions.fieldSearch.text.trim() !== '') {
      const result = await this.runQuery(collection, queryOptions);
      return { ...result, isFromCache: false };
    }

    const cached = cachePolicy === 'network-only' ? null : await getCached(userId, collection, queryHash);

    if (cached) {
      this.runQuery(collection, queryOptions)
        .then(async (result) => {
          await setCached(userId, collection, queryHash, result);
          // Told outside the catch below, which is for the network: an
          // exception from the caller's callback is the caller's to see.
          if (onRefresh) queueMicrotask(() => onRefresh({ ...result, isFromCache: false }));
        })
        .catch(() => {
          // Network unavailable — cached data already returned
        });
      return { ...cached, isFromCache: true };
    }

    const result = await this.runQuery(collection, queryOptions);
    await setCached(userId, collection, queryHash, result);
    return { ...result, isFromCache: false };
  }

  /**
   * Forget this client's cached query results for a collection, so the next
   * `query` waits for the server. For data changed elsewhere: by a Function,
   * a server, or another user. The SDK's own writes already do this.
   */
  async invalidate(collection: string): Promise<void> {
    await invalidateCache(this.getUserId() ?? 'anonymous', collection);
    void refreshCollectionQueries(collection);
  }

  // ─── Insert (online-first with offline fallback) ───────────────────────────

  /**
   * Insert a new record into a collection.
   *
   * Online-first: awaits the server so a server-side rejection (unique
   * violation, validation error, permission denial) surfaces as the typed
   * `KoolbaseDataError` subclass — `insert` now throws `KoolbaseConflictError`
   * with the offending field on a 409, matching `upsert` and `update`.
   *
   * On genuine network failure (server unreachable, timeout) the write is
   * accepted optimistically: saved to the local cache and queued for sync
   * when connectivity returns.
   */
  async insert(
    collection: string,
    data: Record<string, unknown>,
    /** idempotencyKey: run this insert exactly once (E4a). */
    options: KeyedWriteOptions = {}
  ): Promise<KoolbaseRecord> {
    const userId = this.getUserId() ?? 'anonymous';

    try {
      // Online path: await the server and return the authoritative record
      // (with the server-assigned id). Refresh the collection cache so the
      // next query sees real data instead of a stale optimistic copy.
      const raw = await this.request<Record<string, unknown>>(
        'POST',
        '/v1/sdk/db/insert',
        { collection, data },
        keyHeaders(options)
      );
      const record = recordFromWire(raw);
      await invalidateCache(userId, collection);
      void refreshCollectionQueries(collection);
      // The response carries a fresh revision, so caching it keeps the
      // baseline current for whatever edits this record next.
      await cacheRecord(userId, collection, record.id, record.data, record.revision);
      return record;
    } catch (e) {
      // Server-reachable rejection: the server saw the request and refused.
      // Surface to the caller without writing optimistic state or queuing —
      // the server has already decided it will not accept this write, and
      // queuing it would just spin SyncEngine until max retries.
      // Anything the server answered with — a refusal, a conflict, a rejected
      // credential — must not be queued: it will be refused again on every
      // retry. Checked against the root rather than the data family, because a
      // rejected credential belongs to no single surface.
      if (e instanceof KoolbaseError) throw e;

      // The queue is per-user, and signed out there is no user: filing this
      // into the anonymous bucket would queue real work where no signed-in
      // sync ever looks — the fake-zero's origin. Refusing is honest; the
      // caller knows the change did not save and can say so.
      if (!this.getUserId()) {
        throw new KoolbaseUnauthenticatedError(
          'Signed out and offline — this change cannot be queued for sync.',
        );
      }

      // Genuine network failure → offline path: save to local cache and
      // queue for SyncEngine to retry when online. Return the optimistic
      // record so the UI has something to render in the meantime.
      const recordId = generateRecordId();
      const optimisticRecord: KoolbaseRecord = {
        id: recordId,
        createdBy: userId,
        data: { ...data, id: recordId },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await optimisticallyInsert(userId, collection, optimisticRecord);
      // No baseline: an insert has no prior state, and the record does not
      // exist on the server yet, so there is nothing to be conditional against.
      // An offline edit to it composes against this queued write instead.
      await queueWrite(userId, {
        id: generateWriteId(),
        operation: 'insert',
        collection,
        recordId: optimisticRecord.id,
        // The record's UUID travels inside the payload: the server honors a
        // caller-supplied id, which is what keeps offline identity alive across
        // the boundary — the whole reason record ids are UUIDs from birth.
        data: optimisticRecord.data,
      });
      return optimisticRecord;
    }
  }

  // ─── Upsert (online-only) ─────────────────────────────────────────────────

  /**
   * Insert a record, or update the existing one matching `match`.
   *
   * The server decides: exactly one match updates it, no match inserts a new
   * record (seeded with the `match` fields), more than one match is an error.
   * Returns the resulting record and a `created` flag (true = inserted, false
   * = updated).
   *
   * Online-only by design. Unlike `insert`, an upsert is NOT queued offline:
   * the insert-vs-update decision needs the server's authoritative view of
   * what already exists, so deferring it could create a duplicate or apply a
   * wrong update on later sync. It throws on network failure instead. A raw
   * fetch is used (not `request`) so the status code is readable: 201 =
   * created, 200 = updated.
   */
  async upsert(
    collection: string,
    match: Record<string, unknown>,
    data: Record<string, unknown>,
    /** idempotencyKey: run this upsert exactly once (E4a). */
    options: KeyedWriteOptions = {}
  ): Promise<UpsertResult> {
    const { status, data: body } = await this.requestWithStatus<Record<string, unknown>>(
      'POST',
      '/v1/sdk/db/upsert',
      { collection, match, data },
      keyHeaders(options)
    );

    const created = status === 201;
    const record = recordFromWire(body as Record<string, unknown>);

    // Keep the cache fresh, same intent as insert's post-success invalidate.
    const userId = this.getUserId() ?? 'anonymous';
    await invalidateCache(userId, collection);
    void refreshCollectionQueries(collection);
    await cacheRecord(userId, collection, record.id, record.data, record.revision);

    return { record, created };
  }

  // ─── Delete where (online-only) ─────────────────────────────────────────────

  /**
   * Bulk-delete every record in `collection` matching `filters`.
   *
   * The server applies the collection's delete rule (scoping to the caller for
   * owner/scoped rules) and returns the number of records deleted.
   *
   * Online-only by design — like upsert, this is NOT queued offline: a bulk
   * delete needs the server's authoritative view of what matches, so it throws
   * on network failure rather than risk deleting the wrong set on later sync.
   * The collection cache is invalidated on success.
   */
  async deleteWhere(
    collection: string,
    filters: Record<string, unknown>
  ): Promise<number> {
    const body = await this.request<Record<string, unknown>>(
      'POST',
      '/v1/sdk/db/delete-where',
      { collection, filters }
    );

    const userId = this.getUserId() ?? 'anonymous';
    await invalidateCache(userId, collection);
    void refreshCollectionQueries(collection);

    return (body.deleted as number) ?? 0;
  }

  // ─── Batch (atomic, online-only) ────────────────────────────────────────────

  /**
   * Run multiple writes as a single atomic transaction.
   *
   * All `operations` commit together or none are applied — the server runs
   * them in one database transaction and rolls back entirely on any failure.
   * Operations apply in order and may span multiple collections.
   *
   * Online-only by design (like `upsert` and `deleteWhere`): atomicity needs
   * the server's authoritative view, so a batch is never queued offline — it
   * throws on network failure. A server-side rejection throws a
   * `KoolbaseDataException` whose message identifies which operation failed;
   * nothing was persisted.
   *
   * Returns one `BatchResult` per operation, in order.
   *
   * @example
   * const results = await Koolbase.db.batch([
   *   BatchOp.insert('orders', { total: 50 }),
   *   BatchOp.update(inventoryId, { stock: 9 }),
   *   BatchOp.upsert('counters', { match: { name: 'orders' }, data: { value: 1 } }),
   *   BatchOp.delete(cartItemId),
   * ]);
   */
  async batch(
    operations: BatchOp[],
    /** idempotencyKey: run this batch exactly once (E4a). */
    options: KeyedWriteOptions = {}
  ): Promise<BatchResult[]> {
    if (operations.length === 0) {
      throw new Error('batch requires at least one operation');
    }

    // The collections an update or delete addresses by id, from the device's
    // saved copies, read before the request (12.49.0): a delete leaves nothing
    // to read afterwards.
    const userIdBefore = this.getUserId() ?? 'anonymous';
    const byId = new Map<string, string | undefined>();
    for (const op of operations) {
      if (op.type === 'update' || op.type === 'delete') {
        byId.set(op.recordId, (await getCachedRecord(userIdBefore, op.recordId))?.collection);
      }
    }

    const body = await this.request<Record<string, unknown>>('POST', '/v1/sdk/db/batch', {
      operations: operations.map(batchOpToWire),
    }, keyHeaders(options));

    const results: BatchResult[] = (
      (body.results as Array<Record<string, unknown>>) ?? []
    ).map(r => ({
      type: (r.type as string) ?? '',
      record: r.record
        ? recordFromWire(r.record as Record<string, unknown>)
        : undefined,
      created: r.created as boolean | undefined,
      deleted: (r.deleted as boolean | undefined) ?? false,
    }));

    // Keep the cache consistent with what committed. Insert/upsert carry the
    // collection in the input op; update/delete address records by id, so we
    // don't know the collection at this layer — those refresh naturally on
    // the next query for the affected collection.
    const userId = this.getUserId() ?? 'anonymous';

    // Records returned by a batch carry their own collection on the wire, so
    // they can be cached even where the input op did not name one — which is
    // what the invalidation below cannot do. A batch commits transactionally, so
    // every record here landed together and carries a fresh revision.
    for (const r of results) {
      if (r.record?.collection) {
        await cacheRecord(
          userId,
          r.record.collection,
          r.record.id,
          r.record.data,
          r.record.revision
        );
      }
    }

    // Every collection the batch wrote re-reads its live queries (12.49.0):
    // an insert's or upsert's by its op, an update's by the record it returned
    // or its saved copy, a delete's by its saved copy. One it cannot name --
    // a record never read on this device -- re-runs every live query rather
    // than a guess, as a single delete does.
    const touched = new Set<string>();
    let unknown = false;
    operations.forEach((op, i) => {
      if (op.type === 'insert' || op.type === 'upsert') {
        touched.add(op.collection);
        return;
      }
      const col = results[i]?.record?.collection ?? byId.get(op.recordId);
      if (col) touched.add(col);
      else unknown = true;
    });
    for (const op of operations) {
      if (op.type === 'delete') await removeCachedRecord(userId, op.recordId);
    }
    for (const col of touched) {
      await invalidateCache(userId, col);
      if (!unknown) void refreshCollectionQueries(col);
    }
    if (unknown) void refreshCollectionQueries(undefined);

    return results;
  }

  // ─── Mutate (keyed, exactly once) ───────────────────────────────────────────

  /**
   * Run `operations` as one atomic write, exactly once per `idempotencyKey`
   * (E4a), and say whether this call ran it or replayed it.
   *
   * Use one key per logical write and send the same key on every retry of it.
   * A first run returns `results`; a retry the server had already run returns
   * `replayed: true` with `outcome` (what the original write did) and
   * `current` (each record as it is now). The same key with a different write
   * throws `KoolbaseConflictError` with code `idempotency_key_reused`.
   *
   * Online-only, as `batch`.
   */
  async mutate(operations: BatchOp[], options: { idempotencyKey: string }): Promise<MutationResult> {
    if (operations.length === 0) {
      throw new Error('mutate requires at least one operation');
    }
    const body = await this.request<Record<string, unknown>>(
      'POST',
      '/v1/sdk/db/batch',
      { operations: operations.map(batchOpToWire) },
      { 'Idempotency-Key': options.idempotencyKey, 'Accept-Idempotency': 'v2' }
    );
    if (body?.replayed === true) {
      const outcome = ((body.outcome as Array<Record<string, unknown>>) ?? []).map((o) => ({
        type: (o.type as string) ?? '',
        collection: o.collection as string | undefined,
        id: o.id as string | undefined,
        revisionBefore: o.revision_before as number | undefined,
        revisionAfter: o.revision_after as number | undefined,
        created: o.created as boolean | undefined,
        record: o.record as Record<string, unknown> | undefined,
      }));
      // What the original write left behind may have changed since: live
      // queries re-read rather than trust a cached copy.
      void refreshCollectionQueries(undefined);
      return {
        replayed: true,
        outcome,
        current: (body.current as Array<Record<string, unknown> | null>) ?? [],
        valuesOmitted: body.values_omitted === true,
      };
    }
    const results: BatchResult[] = ((body?.results as Array<Record<string, unknown>>) ?? []).map((r) => ({
      type: (r.type as string) ?? '',
      record: r.record ? recordFromWire(r.record as Record<string, unknown>) : undefined,
      created: r.created as boolean | undefined,
      deleted: (r.deleted as boolean | undefined) ?? false,
    }));
    void refreshCollectionQueries(undefined);
    return { replayed: false, results };
  }

  // ─── Get single record ──────────────────────────────────────────────────────

 async get(recordId: string): Promise<KoolbaseRecord> {
    const raw = await this.request<Record<string, unknown>>(
      'GET',
      `/v1/sdk/db/records/${recordId}`
    );
    const record = recordFromWire(raw);
    // Opening a record then editing it is the other ordinary flow, and a deep
    // link reaches it without a query ever having run.
    if (record.collection) {
      await cacheRecord(
        this.getUserId() ?? 'anonymous',
        record.collection,
        record.id,
        record.data,
        record.revision
      );
    }
    return record;
  }

  /**
   * The device's saved copy of a record: what this device last read, with the
   * changes queued on it applied. Never contacts the server. Null when there is
   * none: never read here, or deleted on this device.
   *
   * For showing something at once while get() asks the server -- saved-first,
   * never saved-only. Kept data and revision, not createdAt or createdBy, which
   * the saved copy does not hold (empty strings here).
   */
  async getSaved(recordId: string): Promise<KoolbaseRecord | null> {
    const userId = this.getUserId() ?? 'anonymous';
    const base = await this.resolveBaseline(userId, recordId);
    if (!base) return null;
    return {
      id: recordId,
      collection: base.collection,
      data: { ...base.baseline },
      createdAt: '',
      updatedAt: '',
      revision: base.revision,
    };
  }

  // ─── Conflicts ──────────────────────────────────────────────────────────────

  /**
   * Writes that could not be applied, waiting for a decision.
   *
   * Held rather than discarded, and surviving restarts. An app that never reads
   * these accumulates them invisibly, with the changes they hold never applied —
   * so if you support offline editing, surface them somewhere.
   */
  /**
   * Changes made offline, waiting to be sent. Oldest first.
   *
   * For sync indicators ("3 changes waiting") and for warning a user who is
   * about to log out with unsynced edits — see [PendingWrite] for why that
   * moment matters. Snapshot, not a live handle; per-user.
   */
  async pendingWrites(): Promise<PendingWrite[]> {
    const userId = this.requireUserId('the pending-write queue');
    const { pending } = await readOfflineState(userId);
    return pending.map(toPendingWrite);
  }

  /**
   * The pending writes now, and again whenever they change -- here, in another
   * tab, or because the signed-in user changed. For a sync badge that reflects
   * reality. null while signed out: per-user state has no answer then, and a
   * fake empty list is how a badge says "all synced" while a user's changes
   * sit queued. Returns the unsubscribe.
   */
  watchPendingWrites(listener: (writes: PendingWrite[] | null) => void): () => void {
    return this.watchState(async (userId) => {
      if (!userId) return () => listener(null);
      const { pending } = await readOfflineState(userId);
      const writes = pending.map(toPendingWrite);
      return () => listener(writes);
    });
  }

  /** The unresolved conflicts now, and again whenever they change. null while signed out. */
  watchConflicts(listener: (conflicts: KoolbaseConflict[] | null) => void): () => void {
    return this.watchState(async (userId) => {
      if (!userId) return () => listener(null);
      const list = await this.conflicts();
      return () => listener(list);
    });
  }

  /**
   * The signed-in user changed: every watcher reads again, for the new user
   * (or null, signed out). Koolbase.initialize wires it to auth changes.
   */
  sessionChanged(): void {
    for (const emit of [...this.stateWatchers]) emit();
  }

  private readonly stateWatchers = new Set<() => void>();
  private offStateChange: (() => void) | null = null;

  /**
   * One watcher: reads at once, then on every change to the signed-in user's
   * offline state. Reads can finish out of order; only the latest delivers.
   */
  private watchState(read: (userId: string | null) => Promise<() => void>): () => void {
    let latest = 0;
    let active = true;
    const emit = () => {
      const mine = ++latest;
      read(this.getUserId()).then(
        (deliver) => { if (active && mine === latest) deliver(); },
        () => { /* an unreadable state is not a change worth reporting */ },
      );
    };
    this.stateWatchers.add(emit);
    if (!this.offStateChange) {
      this.offStateChange = onOfflineStateChange((userId) => {
        if (userId === this.getUserId()) for (const w of [...this.stateWatchers]) w();
      });
    }
    emit();
    return () => {
      active = false;
      this.stateWatchers.delete(emit);
      if (this.stateWatchers.size === 0 && this.offStateChange) {
        this.offStateChange();
        this.offStateChange = null;
      }
    };
  }

  /**
   * Count and total over a whole collection, with the read rule applied
   * inside the query.
   *
   * Not a paged query you add up yourself: the server aggregates the entire
   * authorized set. And never a bare number — collections are schemaless, so
   * a sum that quietly skipped three malformed rows would be a wrong number
   * that looks right. Check `accounting` for what contributed.
   *
   * ```ts
   * const r = await db.aggregate({
   *   collection: 'orders',
   *   groupBy: { field: 'created_at', bucket: 'month', timezone: 'Africa/Accra' },
   *   measures: [{ aggregate: 'sum', field: 'total', as: 'revenue' }],
   * });
   * ```
   *
   * A calendar bucket requires a timezone and the types enforce it: midnight
   * means nothing without one, and Accra and UTC disagree about which day a
   * 23:30 sale belongs to.
   */
  async aggregate(
    request: KoolbaseAggregateRequest
  ): Promise<KoolbaseAggregateResult> {
    if (request.filter && request.where?.length) {
      throw new TypeError('aggregate: provide filter or where, not both.');
    }
    const raw = await this.request<Record<string, unknown>>(
      'POST',
      '/v1/sdk/db/aggregate',
      {
        collection: request.collection,
        ...(request.where?.length ? { where: request.where } : {}),
        // The typed filter, as a list sends it: `where` as an object.
        ...(request.filter
          ? { where: request.filter, ...(request.timezone ? { timezone: request.timezone } : {}) }
          : {}),
        ...(request.groupBy
          ? {
              group_by: {
                field: request.groupBy.field,
                ...(request.groupBy.bucket
                  ? {
                      bucket: request.groupBy.bucket,
                      timezone: request.groupBy.timezone,
                    }
                  : {}),
              },
            }
          : {}),
        measures: request.measures.map((m) => ({
          aggregate: m.aggregate,
          ...(m.field ? { field: m.field } : {}),
          // sum_product: the second field, and its scale when given.
          ...(m.by ? { by: m.by } : {}),
          ...(m.byScale ? { by_scale: m.byScale } : {}),
          as: m.as,
        })),
        // C6: values the server derives from the measures, and a comparison
        // with the previous period.
        ...(request.derived?.length ? { derived: request.derived } : {}),
        ...(request.compare
          ? {
              compare: {
                field: request.compare.field,
                period:
                  typeof request.compare.period === 'object' && 'lastDays' in request.compare.period
                    ? { last_days: request.compare.period.lastDays }
                    : request.compare.period,
                timezone: request.compare.timezone,
              },
            }
          : {}),
      }
    );

    const accountingOf = (
      rawAccounting: unknown
    ): Record<string, KoolbaseAggregateAccounting> => {
      const out: Record<string, KoolbaseAggregateAccounting> = {};
      for (const [name, a] of Object.entries(
        (rawAccounting as Record<string, Record<string, unknown>>) ?? {}
      )) {
        out[name] = {
          counted: Number(a.counted ?? 0),
          skipped: Number(a.skipped ?? 0),
          skippedReason: a.skipped_reason as
            | 'missing'
            | 'not_numeric'
            | 'mixed'
            | undefined,
          ...(a.skipped_by_field && typeof a.skipped_by_field === 'object'
            ? { skippedByField: a.skipped_by_field as Record<string, number> }
            : {}),
        };
      }
      return out;
    };
    const accounting = accountingOf(raw.accounting);

    return {
      groups: ((raw.groups as Record<string, unknown>[]) ?? []).map((g) => ({
        category: String(g.category ?? ''),
        values: (g.values as Record<string, number | null>) ?? {},
        // Exact decimals, as strings (C5): money is read from here.
        exact: (g.exact as Record<string, string | null>) ?? {},
        // Below the collection's count minimum (#299): "Fewer than N".
        ...(typeof g.fewer_than === 'number' ? { fewerThan: g.fewer_than } : {}),
        // C6: the previous window's measures, and the derived values.
        ...(g.previous && typeof g.previous === 'object'
          ? {
              previous: {
                values:
                  ((g.previous as Record<string, unknown>).values as Record<string, number | null>) ?? {},
                exact:
                  ((g.previous as Record<string, unknown>).exact as Record<string, string | null>) ?? {},
              },
            }
          : {}),
        ...(g.derived && typeof g.derived === 'object'
          ? { derived: g.derived as Record<string, KoolbaseDerivedValue> }
          : {}),
      })),
      matched: Number(raw.matched ?? 0),
      accounting,
      // Explicitly boolean: a missing field must read as false, not
      // undefined, or `if (!r.tooManyGroups)` passes on a refused request.
      tooManyGroups: raw.too_many_groups === true,
      // Below the collection's count minimum (#299): matched is 0 and the
      // number is not said -- show "Fewer than N", never 0.
      ...(typeof raw.fewer_than === 'number' ? { fewerThan: raw.fewer_than } : {}),
      // C6, with compare: what was compared, and the previous window's own counts.
      ...(raw.periods && typeof raw.periods === 'object'
        ? { periods: raw.periods as KoolbasePeriods }
        : {}),
      ...(typeof raw.previous_matched === 'number' ? { previousMatched: raw.previous_matched } : {}),
      ...(raw.previous_accounting && typeof raw.previous_accounting === 'object'
        ? { previousAccounting: accountingOf(raw.previous_accounting) }
        : {}),
      ...(typeof raw.has_prior_data === 'boolean' ? { hasPriorData: raw.has_prior_data } : {}),
    };
  }

  async conflicts(): Promise<KoolbaseConflict[]> {
    const userId = this.requireUserId('the conflict list');
    const { conflicts } = await readOfflineState(userId);
    return conflicts.map(
      (c) =>
        new KoolbaseConflict(
          c.id,
          c.reason,
          c.operation,
          c.collection,
          c.recordId,
          c.local,
          c.baseline,
          c.server,
          c.baseRevision,
          c.serverRevision,
          c.createdAt,
          this.conflictResolver,
        ),
    );
  }

  /**
   * Resolves by id, reloading the stored conflict first.
   *
   * A conflict object handed to a UI can sit there while someone decides, and a
   * sync pass may resolve it or another write supersede it meanwhile. Acting on
   * values captured when the object was built would write against a state that
   * no longer exists.
   */
  private readonly conflictResolver: ConflictResolver = {
    resolveWithLocal: async (id) => {
      const c = await this.requireConflict(id);
      await this.applyResolution(c, c.local ?? {});
    },
    resolveWithMerge: async (id, data) => {
      const c = await this.requireConflict(id);
      await this.applyResolution(c, data);
    },
    resolveWithServer: async (id) => {
      const c = await this.requireConflict(id);
      // The server's version stands. Recorded as a decision by removing the
      // conflict, rather than the change quietly disappearing -- and what
      // stands is what the writes held behind it now build on.
      await this.settleConflict(c, c.server, c.serverRevision);
      await this.showServerVersion(c);
    },
    abandon: async (id) => {
      const c = await this.requireConflict(id);
      // Neither version claimed to win, so the record stands as the server
      // has it: what anything still queued must build on.
      await this.settleConflict(c, c.server, c.serverRevision);
      await this.showServerVersion(c);
    },
  };

  /**
   * Per-user state demands a user. Signed out, "no answer" must not be
   * disguised as "empty" — tonight's fake-zero: the display read the anonymous
   * bucket while a signed-in user's writes sat unseen in theirs.
   */
  private requireUserId(doing: string): string {
    const userId = this.getUserId();
    if (!userId) {
      throw new KoolbaseUnauthenticatedError(
        `Signed out — ${doing} is per-user state and has no answer without a user.`,
      );
    }
    return userId;
  }

  private async requireConflict(id: string): Promise<QueuedConflict> {
    const userId = this.requireUserId('conflict resolution');
    const { conflicts } = await readOfflineState(userId);
    const found = conflicts.find((c) => c.id === id);
    if (!found) {
      throw new KoolbaseDataError(
        'That conflict is no longer outstanding — it may already have been resolved.',
        'conflict_not_found',
      );
    }
    return found;
  }

  /**
   * Removes a decided conflict and points the writes held behind it at the
   * state the record is now in -- in one transaction, so the conflict can
   * never be gone while its held writes still describe the old world.
   *
   * Without a known state (a refused add, a delete) there is nothing to
   * rebase onto: the conflict is removed and the held writes stay as they are.
   */
  private async settleConflict(
    c: QueuedConflict,
    resolved: Record<string, unknown> | undefined,
    revision: number | undefined,
  ): Promise<void> {
    if (!resolved || !c.recordId) {
      await this.dropConflict(c.id);
      return;
    }
    const userId = this.requireUserId('conflict resolution');
    await mutateOfflineState(userId, (s) => {
      s.conflicts = s.conflicts.filter((x) => x.id !== c.id);
      rebaseHeldWrites(s, c.recordId, resolved, revision);
    });
  }

  /**
   * The server's version stands (keep theirs, abandon): the device's saved
   * copy takes it -- it still held the refused change -- and what shows the
   * collection hears of it (R125), so the screen stops showing what was
   * discarded, offline too.
   */
  private async showServerVersion(c: QueuedConflict): Promise<void> {
    const userId = this.getUserId();
    if (userId && c.recordId && c.server) {
      const fields = Object.fromEntries(Object.entries(c.server).filter(([k]) => !k.startsWith('$')));
      await cacheRecord(userId, c.collection, c.recordId, fields, c.serverRevision);
      await updateInCachedQueries(userId, c.collection, c.recordId, fields);
    }
    void refreshCollectionQueries(c.collection);
  }

  private async dropConflict(id: string): Promise<void> {
    const userId = this.requireUserId('conflict resolution');
    await mutateOfflineState(userId, (s) => {
      s.conflicts = s.conflicts.filter((c) => c.id !== id);
    });
  }

  /**
   * Issues the resolving write, conditional on the revision the refusal
   * reported, and clears the conflict only once the server accepts it.
   *
   * Clearing first would lose the change if the write then failed.
   */
  private async applyResolution(
    c: QueuedConflict,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const rev = c.serverRevision;
    // What the server now holds, from its answer: the state held writes build on.
    let landed: Record<string, unknown> | null = null;
    try {
      if (c.operation === 'insert') {
        // Resolving a rejected insert IS the insert, retried — with amended
        // data via resolveWithMerge (the "fix the colliding title" path).
        // Unconditional: there is no revision to be conditional against,
        // because there is no record. The conflict's id rides as the
        // idempotency key, so a resolution whose response is lost returns the
        // original on retry rather than duplicating — the queue's own
        // lost-response discipline, extended to the one insert path that
        // lacked it.
        landed = await this.request<Record<string, unknown>>('POST', '/v1/sdk/db/insert', {
          collection: c.collection,
          data: payload,
          idempotency_key: c.id,
        });
      } else if (c.operation === 'delete') {
        const q = rev !== undefined ? `?expected_revision=${rev}` : '';
        await this.request<null>('DELETE', `/v1/sdk/db/records/${c.recordId}${q}`);
      } else {
        landed = await this.request<Record<string, unknown>>(
          'PATCH',
          `/v1/sdk/db/records/${c.recordId}`,
          { data: payload, ...(rev !== undefined ? { expected_revision: rev } : {}) },
        );
      }
    } catch (e) {
      // A refusal must teach the stored conflict, not just gate it. The 409
      // carries the server's current revision and record; absorbing them makes
      // the NEXT attempt conditional against reality. Without this, every
      // retry replays the stale condition and a conflict whose resolution
      // fails once is permanently unresolvable except by abandon —
      // device-proven: three identical refusals against an unchanged server.
      const details =
        e instanceof KoolbaseDataError ? e.details : undefined;
      const current = details?.current_revision;
      const record = details?.record as Record<string, unknown> | undefined;
      if (typeof current === 'number') {
        await mutateOfflineState(this.requireUserId('conflict resolution'), (st) => {
          const stored = st.conflicts.find((x) => x.id === c.id);
          if (!stored) return;
          stored.serverRevision = current;
          // Storing the fresh server snapshot IS the divergence update: the
          // public conflict computes divergentFields from local vs server.
          if (record) stored.server = record;
        });
        throw new KoolbaseDataError(
          'The record has changed again while deciding. The conflict now ' +
            'reflects the server\'s current state — review and retry.',
          'revision_mismatch',
        );
      }
      throw e;
    }
    const landedRevision = landed && typeof landed.$revision === 'number' ? landed.$revision : undefined;
    await this.settleConflict(c, landed ?? undefined, landedRevision);
    await invalidateCache(this.getUserId() ?? 'anonymous', c.collection);
    void refreshCollectionQueries(c.collection);
  }

  // ─── Update (online-first with offline fallback) ───────────────────────────

  /**
   * Update a record's fields by id.
   *
   * Online-first: awaits the server so a server-side rejection (unique
   * violation, not found, permission denial) surfaces as the typed
   * `KoolbaseDataError` subclass. An update that would violate a unique
   * constraint now throws `KoolbaseConflictError` with the offending field —
   * same shape as `insert` and `upsert`.
   *
   * On genuine network failure the update is queued for sync and a partial
   * optimistic record is returned so the UI can re-render the new fields
   * immediately.
   */
  /**
   * The record's state as the SDK last knew it, for composing an offline
   * mutation against.
   *
   * Two sources, in order. A record created offline is not in the cache as a
   * server record, but its queued insert holds the state a later edit builds on
   * — insert-then-correct is the ordinary offline sequence. Otherwise the cached
   * copy, with the revision it was read at.
   *
   * Null when neither exists: never seen on this device, or a queued delete has
   * already removed it locally.
   */
  private async resolveBaseline(
    userId: string,
    recordId: string
  ): Promise<{ baseline: Record<string, unknown>; revision?: number; collection: string } | null> {
    const state = await readOfflineState(userId);
    const queued = state.pending.filter((w: { recordId?: string }) => w.recordId === recordId);
    if (queued.length > 0) {
      let projected: Record<string, unknown> | null = null;
      for (const w of queued) {
        if (w.operation === 'insert') projected = { ...(w.data ?? {}) };
        // An edit applies to the record as it was: the queued add's state, or
        // -- first in a chain with no add -- the baseline the edit was made
        // against. Starting from nothing dropped every field it did not touch.
        else if (w.operation === 'update') projected = { ...(projected ?? w.baseline ?? {}), ...(w.data ?? {}) };
        else if (w.operation === 'delete') projected = null;
      }
      // A chain ending in a delete leaves nothing to build on: editing a record
      // already removed locally is a contradiction in the SDK's own state, not
      // a conflict to resolve against the server.
      if (projected === null) return null;
      return {
        baseline: projected,
        revision: queued[queued.length - 1].baseRevision,
        collection: queued[0].collection,
      };
    }
    const cached = await getCachedRecord(userId, recordId);
    if (!cached) return null;
    return { baseline: cached.data, revision: cached.revision, collection: cached.collection };
  }

  async update(
    recordId: string,
    data: Record<string, unknown>,
    /** expectedRevision: apply only if the record still carries it; refused
     *  with KoolbaseRevisionMismatchError otherwise (as the Flutter SDK). */
    options: { expectedRevision?: number } & KeyedWriteOptions = {}
  ): Promise<KoolbaseRecord> {
    const userId = this.getUserId() ?? 'anonymous';
    // Resolved before the request, so a network failure has somewhere to go.
    const base = await this.resolveBaseline(userId, recordId);

    try {
      const raw = await this.request<Record<string, unknown>>(
        'PATCH',
        `/v1/sdk/db/records/${recordId}`,
        { data, ...(options.expectedRevision !== undefined ? { expected_revision: options.expectedRevision } : {}) },
        keyHeaders(options)
      );
      const updated = recordFromWire(raw);
      // Its collection's live queries re-run (every one, if the record's
      // collection is not known).
      const refreshed = updated.collection;
      if (updated.collection) {
        await cacheRecord(
          userId,
          updated.collection,
          updated.id,
          updated.data,
          updated.revision
        );
      }
      void refreshCollectionQueries(refreshed);
      return updated;
    } catch (e) {
      // Server-reachable rejection: surface to caller without queuing — the
      // server already refused the write and will refuse it again on retry.
      // Anything the server answered with — a refusal, a conflict, a rejected
      // credential — must not be queued: it will be refused again on every
      // retry. Checked against the root rather than the data family, because a
      // rejected credential belongs to no single surface.
      // Refused as stale: the server holds newer data, so show it -- the
      // collection's live queries re-run in the background (as Flutter).
      if (e instanceof KoolbaseRevisionMismatchError) void refreshCollectionQueries(base?.collection);
      if (e instanceof KoolbaseError) throw e;

      // Genuine network failure. Queueable only if the SDK knows what the
      // change was composed against — without that, replay would apply it
      // blindly and overwrite whatever happened while the device was away.
      if (!base) {
        throw new KoolbaseOfflineBaselineUnavailableError(
          'This record must be read at least once before it can be updated offline.'
        );
      }
      await queueWrite(userId, {
        id: generateWriteId(),
        operation: 'update',
        collection: base.collection,
        recordId,
        data,
        baseline: base.baseline,
        baseRevision: base.revision,
      });
      const merged = { ...base.baseline, ...data };
      await cacheRecord(userId, base.collection, recordId, merged, base.revision);
      // And in the saved lists, so they show what the user just changed.
      await updateInCachedQueries(userId, base.collection, recordId, data);
      // What shows it hears of it, as after an online write (R125): a shown
      // record reads its saved copy, which holds the change.
      void refreshCollectionQueries(base.collection);
      // Optimistic: durable locally and queued to send, not yet accepted.
      return {
        id: recordId,
        collection: base.collection,
        data: merged,
        createdAt: '',
        updatedAt: new Date().toISOString(),
        revision: base.revision,
      };
    }
  }

  // ─── Delete ─────────────────────────────────────────────────────────────────

  async delete(
    recordId: string,
    /** expectedRevision: delete only if the record still carries it (as the
     *  Flutter SDK) -- removing a record someone changed a moment ago is the
     *  more destructive stale write. */
    options: { expectedRevision?: number } & KeyedWriteOptions = {}
  ): Promise<void> {
    const userId = this.getUserId() ?? 'anonymous';
    const base = await this.resolveBaseline(userId, recordId);
    try {
      await this.request<null>(
        'DELETE',
        `/v1/sdk/db/records/${recordId}${options.expectedRevision !== undefined ? `?expected_revision=${options.expectedRevision}` : ''}`,
        undefined,
        keyHeaders(options)
      );
      await removeCachedRecord(userId, recordId);
      // Its collection is known from the baseline when the record was seen;
      // otherwise every live query re-runs, rather than a guess.
      void refreshCollectionQueries(base?.collection);
    } catch (e) {
      // A server that answered has refused: a permission denial or a missing
      // record will be refused again on every retry, so surface it rather than
      // queueing. An app told a delete succeeded when it did not has no way to
      // learn otherwise.
      // Anything the server answered with — a refusal, a conflict, a rejected
      // credential — must not be queued: it will be refused again on every
      // retry. Checked against the root rather than the data family, because a
      // rejected credential belongs to no single surface.
      // Refused as stale: the server holds newer data, so show it -- the
      // collection's live queries re-run in the background (as Flutter).
      if (e instanceof KoolbaseRevisionMismatchError) void refreshCollectionQueries(base?.collection);
      if (e instanceof KoolbaseError) throw e;
      // Genuine network failure. Queued here rather than before the request,
      // which would leave a successful delete in the queue to replay later
      // against a record that may since have been recreated under the same id.
      // A delete replayed without knowing what the record was would remove
      // something the user last saw hours earlier and which may have changed
      // since — the more destructive kind of stale write.
      if (!base) {
        throw new KoolbaseOfflineBaselineUnavailableError(
          'This record must be read at least once before it can be deleted offline.'
        );
      }
      await queueWrite(userId, {
        id: generateWriteId(),
        operation: 'delete',
        collection: base.collection,
        recordId,
        baseline: base.baseline,
        baseRevision: base.revision,
      });
      // The queued write holds its own copy of the baseline, so removing the
      // cached record costs nothing and keeps local reads consistent with what
      // the user just did -- saved lists included.
      await removeCachedRecord(userId, recordId);
      await removeFromCachedQueries(userId, base.collection, recordId);
    }
  }


  // ─── Vectors ────────────────────────────────────────────────────────────────

  /**
   * Write (or replace) a vector for a record on the named `field`.
   *
   * The field must already be declared on the collection via the dashboard
   * or CLI. `vector.length` must match the field's declared dimension;
   * otherwise throws `KoolbaseVectorDimensionMismatchError`. A field Koolbase
   * embeds itself refuses it with `KoolbaseAutoEmbeddingManagedError`: write
   * the record's fields instead.
   *
   * Online-only — vectors are not cached locally or queued offline because
   * HNSW similarity search has no useful offline semantics.
   *
   * @example
   * await Koolbase.db.setVector(
   *   articleId,
   *   'embedding',
   *   await myEmbeddingModel.encode(article.content),
   * );
   */
  async setVector(
    recordId: string,
    field: string,
    vector: number[],
  ): Promise<void> {
    await this.request<null>('POST', '/v1/sdk/db/set-vector', {
      record_id: recordId,
      field,
      vector,
    });
  }

  /**
   * Read a record's stored vector on the named `field`.
   *
   * Throws `KoolbaseNotFoundError` if either the field is not declared or
   * no vector has been set for this record on this field. Throws
   * `KoolbasePermissionError` if the caller cannot read this record per
   * the collection's read rule.
   *
   * Online-only.
   *
   * @example
   * const v = await Koolbase.db.getVector(articleId, 'embedding');
   * console.log(`${v.vector.length}-dim, updated ${v.updatedAt}`);
   */
  async getVector(recordId: string, field: string): Promise<KoolbaseVector> {
    const raw = await this.request<{
      record_id: string;
      field_name: string;
      vector: number[];
      created_at: string;
      updated_at: string;
    }>('POST', '/v1/sdk/db/get-vector', { record_id: recordId, field });
    return {
      recordId: raw.record_id,
      fieldName: raw.field_name,
      vector: raw.vector,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
    };
  }

  /**
   * Remove a record's stored vector on the named `field`.
   *
   * Online-only. Throws `KoolbaseNotFoundError` if no vector is set for
   * `(recordId, field)`; throws `KoolbasePermissionError` if the caller
   * cannot write this record per the collection's write rule.
   *
   * Note: this removes the vector from the dimension table but does NOT
   * remove the field declaration itself — the field stays on the
   * collection and is still settable on other records.
   */
  async deleteVector(recordId: string, field: string): Promise<void> {
    await this.request<null>('POST', '/v1/sdk/db/delete-vector', {
      record_id: recordId,
      field,
    });
  }

  /**
   * Queue an embedding job for a record's vector field. The server's
   * embedding worker picks it up within ~1 second.
   *
   * If `text` is omitted, the vector field's configured `source_field`
   * value on the record is used.
   *
   * @example
   * await Koolbase.db.embedText({
   *   collection: 'articles',
   *   recordId: article.$id,
   *   vectorField: 'content_embedding',
   * });
   */
  async embedText(opts: {
    collection: string;
    recordId: string;
    vectorField: string;
    text?: string;
  }): Promise<void> {
    const body: Record<string, unknown> = {
      collection: opts.collection,
      record_id: opts.recordId,
      vector_field: opts.vectorField,
    };
    if (opts.text && opts.text.length > 0) {
      body.text = opts.text;
    }
    await this.request<{ queued: boolean }>('POST', '/v1/sdk/db/embed-text', body);
  }

  /**
   * Search for records based on their semantic similarity to a query.
   *
   * @example
   * // Server-side embedding — most common:
   * const result = await Koolbase.db.searchSemantic({
   *   collection: 'articles',
   *   field: 'content_embedding',
   *   queryText: 'how do I configure CI/CD?',
   *   limit: 10,
   * });
   *
   * // Client-side embedding:
   * const result = await Koolbase.db.searchSemantic({
   *   collection: 'articles',
   *   field: 'content_embedding',
   *   queryVector: precomputed,
   *   limit: 10,
   * });
   *
   * // Hybrid search (vector + BM25, RRF-fused):
   * const result = await Koolbase.db.searchSemantic({
   *   collection: 'articles',
   *   field: 'content_embedding',
   *   queryText: 'how do I configure CI/CD?',
   *   mode: 'hybrid',
   *   minSimilarity: 70,
   * });
   *
   * `mode` selects the retrieval strategy:
   * - `'semantic'` (default) — pure vector search via HNSW
   * - `'lexical'` — pure BM25 over the field's source text
   * - `'hybrid'` — vector + lexical, RRF-fused (k=60)
   *
   * `minSimilarity` (0..100, optional) filters out results below the
   * given similarity percentage server-side. Saves bandwidth on weak
   * matches. Only valid for semantic and hybrid; rejected by the
   * server on lexical mode.
   */
  async searchSemantic(opts: {
    collection: string;
    field: string;
    queryVector?: number[];
    queryText?: string;
    limit?: number;
    where?: Record<string, unknown>;
    mode?: SearchMode;
    minSimilarity?: number;
    /** The typed filter (#165, #173): the tree list queries take, applied
     *  inside the collection's read rule in every mode. Not with `where`. */
    filter?: KbWhereNode;
    /** The IANA zone the filter's days are read in; the device's if unset. */
    timezone?: string;
  }): Promise<SemanticSearchResult> {
    if (opts.filter && opts.where && Object.keys(opts.where).length > 0) {
      throw new TypeError('searchSemantic: provide filter or where, not both.');
    }
    const hasVector = Array.isArray(opts.queryVector) && opts.queryVector.length > 0;
    const hasText = typeof opts.queryText === 'string' && opts.queryText.trim().length > 0;
    if (!hasVector && !hasText) {
      throw new Error('searchSemantic: provide either queryVector or queryText.');
    }
    if (hasVector && hasText) {
      throw new Error('searchSemantic: provide only one of queryVector or queryText.');
    }
    if (
      opts.minSimilarity !== undefined &&
      (opts.minSimilarity < 0 || opts.minSimilarity > 100)
    ) {
      throw new Error(
        `searchSemantic: minSimilarity must be between 0 and 100, got ${opts.minSimilarity}.`,
      );
    }
    const body: Record<string, unknown> = {
      collection: opts.collection,
      field: opts.field,
      limit: opts.limit ?? 20,
      // Always send mode so the server uses the SDK's intent rather
      // than its own default. Omitting for 'semantic' would also work
      // (server defaults to semantic) but explicit is safer if the
      // server's default ever shifts.
      mode: opts.mode ?? 'semantic',
    };
    if (hasVector) body.query_vector = opts.queryVector;
    if (hasText) body.query_text = opts.queryText;
    if (opts.where && Object.keys(opts.where).length > 0) {
      body.where = opts.where;
    }
    if (opts.minSimilarity !== undefined) {
      body.min_similarity = opts.minSimilarity;
    }
    if (opts.filter) {
      body.filter = opts.filter;
      const zone = opts.timezone ?? deviceZone();
      if (zone) body.timezone = zone;
    }
    const raw = await this.request<{
      results: Array<{ record: Record<string, unknown>; distance: number }>;
      total: number;
    }>('POST', '/v1/sdk/db/search-semantic', body);
    // A hit carries the complete public record, not a projection, so these are
    // safe to cache as baselines. A trimmed record would be worse than none: an
    // offline edit would compose against an incomplete picture and conflict
    // detection would compare against fields that were never there.
    const hits = (raw.results ?? []).map((r: any) => ({
      record: recordFromWire(r.record),
      distance: r.distance,
    }));
    const searchUserId = this.getUserId() ?? 'anonymous';
    await Promise.all(
      hits.map((h: any) =>
        h.record.collection
          ? cacheRecord(
              searchUserId,
              h.record.collection,
              h.record.id,
              h.record.data,
              h.record.revision
            )
          : Promise.resolve()
      )
    );

    return {
      hits: hits,
      total: raw.total ?? (raw.results ?? []).length,
    };
  }

  // ─── Manual sync ────────────────────────────────────────────────────────────

  async syncPendingWrites(): Promise<void> {
    await this.syncEngine.flush();
  }
}
