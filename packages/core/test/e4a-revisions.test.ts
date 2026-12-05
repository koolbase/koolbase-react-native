import { KoolbaseDatabase } from '../src/database';
import { setPlatform } from '../src/platform';
import { testPlatform } from './platform';
import { clearQueryRefreshers } from '../src/query-refresh';
import { BatchOp } from '../src/types';
import { KoolbaseRevisionMismatchError } from '../src/database-errors';

// E4a (claude/e4a_concurrency_contract.md, cases 17 and 18): batch update and
// delete take expectedRevision; a conflict says whether the record could be
// read, and carries no record when it could not; revisions up to 2^53 - 1
// travel exactly.

const config = { baseUrl: 'https://api.test', publicKey: 'pk' } as never;
const MAX = Number.MAX_SAFE_INTEGER; // 2^53 - 1

function respond(body: unknown, status = 200) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as never;
}
const calls = () => (global.fetch as jest.Mock).mock.calls;
const db = () => new KoolbaseDatabase(config, () => 'user-1', async () => 'token');

describe('E4a revisions', () => {
  beforeEach(async () => {
    setPlatform(await testPlatform());
    clearQueryRefreshers();
  });

  it('batch update and delete send expected_revision only when asked', async () => {
    respond({ results: [{ type: 'update' }, { type: 'delete', deleted: true }, { type: 'update' }, { type: 'delete', deleted: true }] });
    await db().batch([
      BatchOp.update('r1', { n: 1 }, { expectedRevision: 3 }),
      BatchOp.delete('r2', { expectedRevision: 7 }),
      BatchOp.update('r3', { n: 2 }),
      BatchOp.delete('r4'),
    ]);
    expect(JSON.parse(calls()[0][1].body)).toEqual({
      operations: [
        { type: 'update', record_id: 'r1', data: { n: 1 }, expected_revision: 3 },
        { type: 'delete', record_id: 'r2', expected_revision: 7 },
        { type: 'update', record_id: 'r3', data: { n: 2 } },
        { type: 'delete', record_id: 'r4' },
      ],
    });
  });

  it('a withheld conflict says readable false and carries no record', async () => {
    respond({ code: 'revision_mismatch', error: 'changed', details: { expected_revision: 3, current_revision: 5, readable: false } }, 409);
    const err = await db().update('r1', { n: 1 }, { expectedRevision: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(KoolbaseRevisionMismatchError);
    expect(err.readable).toBe(false);
    expect(err.current).toBeUndefined();
    expect(err.currentRevision).toBe(5);
  });

  it('a readable conflict carries the record and readable true; an older API leaves readable undefined', async () => {
    respond({ code: 'revision_mismatch', error: 'changed', details: { expected_revision: 3, current_revision: 5, readable: true, record: { $id: 'r1', n: 9 } } }, 409);
    const a = await db().update('r1', { n: 1 }, { expectedRevision: 3 }).catch((e) => e);
    expect(a.readable).toBe(true);
    expect(a.current).toEqual({ $id: 'r1', n: 9 });
    respond({ code: 'revision_mismatch', error: 'changed', details: { expected_revision: 3, current_revision: 5, record: { $id: 'r1' } } }, 409);
    const b = await db().update('r1', { n: 1 }, { expectedRevision: 3 }).catch((e) => e);
    expect(b.readable).toBeUndefined();
  });

  it('revisions up to 2^53 - 1 travel exactly', async () => {
    respond({ $id: 'r1', $collection: 'tasks', $revision: MAX, n: 1 });
    await db().update('r1', { n: 1 }, { expectedRevision: MAX - 1 });
    expect(calls()[0][1].body).toContain(`"expected_revision":${MAX - 1}`);
    respond({ code: 'revision_mismatch', error: 'changed', details: { expected_revision: MAX - 1, current_revision: MAX, readable: false } }, 409);
    const err = await db().update('r1', { n: 1 }, { expectedRevision: MAX - 1 }).catch((e) => e);
    expect(err.currentRevision).toBe(MAX);
    expect(err.expectedRevision).toBe(MAX - 1);
  });
});
