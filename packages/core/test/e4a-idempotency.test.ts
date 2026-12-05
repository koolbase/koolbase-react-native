import { KoolbaseDatabase } from '../src/database';
import { setPlatform } from '../src/platform';
import { testPlatform } from './platform';
import { clearQueryRefreshers } from '../src/query-refresh';
import { BatchOp } from '../src/types';

// E4a part 2 (claude/e4a_idempotency_contract.md): writes take an
// idempotencyKey and send it as the Idempotency-Key header; mutate asks for
// the replay shape and keeps the original outcome apart from the current.

const config = { baseUrl: 'https://api.test', publicKey: 'pk' } as never;
const KEY = 'key-aaaaaaaaaaaaaaaa';

function respond(body: unknown, status = 200) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => (body === null ? '' : JSON.stringify(body)),
  }) as never;
}
const calls = () => (global.fetch as jest.Mock).mock.calls;
const headersOf = (i = 0) => calls()[i][1].headers as Record<string, string>;
const db = () => new KoolbaseDatabase(config, () => 'user-1', async () => 'token');
const rec = { $id: 'r1', $collection: 'events', $revision: 2, $createdAt: 'x', $updatedAt: 'x', title: 'A' };

describe('E4a idempotency keys', () => {
  beforeEach(async () => {
    setPlatform(await testPlatform());
    clearQueryRefreshers();
  });

  it('each write sends the key as a header only when given one', async () => {
    respond(rec, 201);
    await db().insert('events', { title: 'A' }, { idempotencyKey: KEY });
    expect(headersOf()['Idempotency-Key']).toBe(KEY);
    expect(JSON.parse(calls()[0][1].body)).toEqual({ collection: 'events', data: { title: 'A' } });

    respond(rec, 201);
    await db().insert('events', { title: 'A' });
    expect(headersOf()['Idempotency-Key']).toBeUndefined();

    respond(rec);
    await db().update('r1', { title: 'B' }, { expectedRevision: 1, idempotencyKey: KEY });
    expect(headersOf()['Idempotency-Key']).toBe(KEY);

    respond(null, 204);
    await db().delete('r1', { idempotencyKey: KEY });
    expect(headersOf()['Idempotency-Key']).toBe(KEY);

    respond(rec, 201);
    await db().upsert('events', { title: 'A' }, { n: 1 }, { idempotencyKey: KEY });
    expect(headersOf()['Idempotency-Key']).toBe(KEY);

    respond({ results: [{ type: 'insert', record: rec }] });
    await db().batch([BatchOp.insert('events', { title: 'A' })], { idempotencyKey: KEY });
    expect(headersOf()['Idempotency-Key']).toBe(KEY);
  });

  it('mutate asks for the replay shape and reports a first run', async () => {
    respond({ results: [{ type: 'insert', record: rec }] });
    const res = await db().mutate([BatchOp.insert('events', { title: 'A' })], { idempotencyKey: KEY });
    expect(headersOf()['Idempotency-Key']).toBe(KEY);
    expect(headersOf()['Accept-Idempotency']).toBe('v2');
    expect(res.replayed).toBe(false);
    expect(res.results?.[0].record?.id).toBe('r1');
  });

  it('mutate keeps a replay\'s outcome apart from the current record', async () => {
    respond({
      replayed: true,
      outcome: [{ type: 'update', collection: 'events', id: 'r1', revision_before: 1, revision_after: 2, record: { ...rec, title: 'Mine' } }],
      current: [{ ...rec, $revision: 3, title: 'Theirs' }],
    });
    const res = await db().mutate([BatchOp.update('r1', { title: 'Mine' })], { idempotencyKey: KEY });
    expect(res.replayed).toBe(true);
    expect(res.outcome?.[0]).toMatchObject({ revisionBefore: 1, revisionAfter: 2, record: { title: 'Mine' } });
    expect(res.current?.[0]).toMatchObject({ title: 'Theirs', $revision: 3 });
    expect(res.valuesOmitted).toBe(false);
  });

  it('a record the caller can no longer read replays without values', async () => {
    respond({
      replayed: true,
      outcome: [{ type: 'insert', collection: 'events', id: 'r1', revision_after: 1, record: { $id: 'r1', readable: false } }],
      current: [null],
    });
    const res = await db().mutate([BatchOp.insert('events', { title: 'A' })], { idempotencyKey: KEY });
    expect(res.outcome?.[0].record).toEqual({ $id: 'r1', readable: false });
    expect(res.current?.[0]).toBeNull();
  });
});
