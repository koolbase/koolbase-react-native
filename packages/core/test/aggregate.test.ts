import { KoolbaseDatabase } from '../src/database';
import { setPlatform } from '../src/platform';
import { testPlatform } from './platform';

// Aggregate: count and total over a whole collection.
//
// The endpoint and the Flutter SDK have had this; @koolbase/js could only
// page through records and add them up in the client, which is a different
// and wrong answer — it sees one page, and it sees only what the read rule
// returned to that page.
//
// The part worth testing hardest is the accounting. A sum over a schemaless
// collection can skip a record whose value is missing or not a number, and a
// total that silently excluded three orders is a wrong number that looks
// right. If the mapping drops `accounting`, nothing fails and every caller
// is quietly misinformed.

const config = { baseUrl: 'https://api.test', publicKey: 'pk' } as never;

function respond(body: unknown, status = 200) {
  global.fetch = jest.fn().mockResolvedValue({
    ok: status < 400,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as never;
}

function db(): KoolbaseDatabase {
  return new KoolbaseDatabase(config, () => 'user-1', async () => 'token');
}

describe('aggregate', () => {
  beforeEach(async () => {
    setPlatform(await testPlatform());
  });

  it('sends the snake_case wire shape', async () => {
    respond({ groups: [], matched: 0, accounting: {} });

    await db().aggregate({
      collection: 'orders',
      groupBy: { field: 'created_at', bucket: 'month', timezone: 'Africa/Accra' },
      measures: [{ aggregate: 'sum', field: 'total', as: 'revenue' }],
    });

    const calls = (global.fetch as jest.Mock).mock.calls;
    const [url, init] = calls[calls.length - 1];
    expect(url).toContain('/v1/sdk/db/aggregate');
    expect(JSON.parse(init.body)).toEqual({
      collection: 'orders',
      group_by: { field: 'created_at', bucket: 'month', timezone: 'Africa/Accra' },
      measures: [{ aggregate: 'sum', field: 'total', as: 'revenue' }],
    });
  });

  it('omits group_by and where when absent', async () => {
    // An empty `where: []` is not the same as no filter to a server reading
    // the key's presence, and sending group_by: undefined is worse.
    respond({ groups: [], matched: 0, accounting: {} });

    await db().aggregate({
      collection: 'orders',
      measures: [{ aggregate: 'count', as: 'n' }],
    });

    const calls = (global.fetch as jest.Mock).mock.calls;
    const body = JSON.parse(calls[calls.length - 1][1].body);
    expect(body).toEqual({
      collection: 'orders',
      measures: [{ aggregate: 'count', as: 'n' }],
    });
    expect('group_by' in body).toBe(false);
    expect('where' in body).toBe(false);
  });

  it('a count measure sends no field', async () => {
    respond({ groups: [], matched: 0, accounting: {} });
    await db().aggregate({
      collection: 'orders',
      measures: [{ aggregate: 'count', as: 'n' }],
    });

    const calls = (global.fetch as jest.Mock).mock.calls;
    const body = JSON.parse(calls[calls.length - 1][1].body);
    expect('field' in body.measures[0]).toBe(false);
  });

  it('maps groups and accounting, including why records were skipped', async () => {
    respond({
      groups: [
        { category: '2026-09', values: { revenue: 1200.5 } },
        { category: '2026-08', values: { revenue: 900 } },
      ],
      matched: 903,
      accounting: {
        revenue: { counted: 900, skipped: 3, skipped_reason: 'not_numeric' },
      },
    });

    const r = await db().aggregate({
      collection: 'orders',
      measures: [{ aggregate: 'sum', field: 'total', as: 'revenue' }],
    });

    expect(r.groups).toHaveLength(2);
    expect(r.groups[0].values.revenue).toBe(1200.5);
    expect(r.matched).toBe(903);
    // The whole point: 900 of 903 is a different fact from all of them.
    expect(r.accounting.revenue.counted).toBe(900);
    expect(r.accounting.revenue.skipped).toBe(3);
    expect(r.accounting.revenue.skippedReason).toBe('not_numeric');
  });

  it('too_many_groups comes back as a real false when absent', async () => {
    // A missing field reading as undefined makes `if (!r.tooManyGroups)`
    // pass on a refused request — the caller draws an empty chart as though
    // it were the answer.
    respond({ groups: [], matched: 0, accounting: {} });
    const r = await db().aggregate({
      collection: 'orders',
      measures: [{ aggregate: 'count', as: 'n' }],
    });
    expect(r.tooManyGroups).toBe(false);
  });

  it('a refused request has no groups and says so', async () => {
    respond({ groups: [], matched: 1_000_000, accounting: {}, too_many_groups: true });
    const r = await db().aggregate({
      collection: 'events',
      groupBy: { field: 'user_id' },
      measures: [{ aggregate: 'count', as: 'n' }],
    });

    expect(r.tooManyGroups).toBe(true);
    // Empty deliberately: a partial set drawn as the whole is the wrong
    // number this API exists to prevent.
    expect(r.groups).toEqual([]);
  });
});

describe('aggregate below the count minimum (#299)', () => {
  beforeEach(async () => {
    setPlatform(await testPlatform());
  });

  it('says fewer than N, on the result and on the group', async () => {
    respond({
      groups: [{ category: '', values: { value: null }, fewer_than: 5 }],
      matched: 0,
      accounting: {},
      fewer_than: 5,
    });
    const r = await db().aggregate({
      collection: 'tickets',
      measures: [{ aggregate: 'count', as: 'value' }],
    });
    expect(r.fewerThan).toBe(5);
    expect(r.groups[0].fewerThan).toBe(5);
    expect(r.groups[0].values.value).toBeNull();
  });

  it('is absent when the number is said', async () => {
    respond({
      groups: [{ category: '', values: { value: 120 } }],
      matched: 120,
      accounting: { value: { counted: 120, skipped: 0 } },
    });
    const r = await db().aggregate({
      collection: 'tickets',
      measures: [{ aggregate: 'count', as: 'value' }],
    });
    expect('fewerThan' in r).toBe(false);
    expect('fewerThan' in r.groups[0]).toBe(false);
    expect(r.groups[0].values.value).toBe(120);
  });
});

describe('aggregate with the typed filter', () => {
  beforeEach(async () => {
    setPlatform(await testPlatform());
  });

  const upcoming = {
    field: 'starts_at',
    operator: 'after',
    value: { kind: 'relative_time', preset: 'now' },
  } as never;

  function sent(): Record<string, unknown> {
    const call = (global.fetch as jest.Mock).mock.calls[0];
    return JSON.parse(call[1].body as string);
  }

  it('sends the tree as where, and its zone', async () => {
    respond({ groups: [], matched: 0, accounting: {} });
    await db().aggregate({
      collection: 'events',
      filter: upcoming,
      timezone: 'Africa/Accra',
      measures: [{ aggregate: 'count', as: 'value' }],
    });
    const body = sent();
    expect(body.where).toEqual(upcoming);
    expect(body.timezone).toBe('Africa/Accra');
  });

  it('sends the old filters exactly as before', async () => {
    respond({ groups: [], matched: 0, accounting: {} });
    await db().aggregate({
      collection: 'events',
      where: [{ field: 'featured', op: 'eq', value: true }],
      measures: [{ aggregate: 'count', as: 'value' }],
    });
    const body = sent();
    expect(body.where).toEqual([{ field: 'featured', op: 'eq', value: true }]);
    expect(body.timezone).toBeUndefined();
  });

  it('refuses filter and where together, before anything is sent', async () => {
    respond({ groups: [], matched: 0, accounting: {} });
    await expect(
      db().aggregate({
        collection: 'events',
        where: [{ field: 'featured', op: 'eq', value: true }],
        filter: upcoming,
        measures: [{ aggregate: 'count', as: 'value' }],
      }),
    ).rejects.toThrow(TypeError);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  // C5: exact totals and the weighted sum.
  it('sends a sum_product with its second field and scale', async () => {
    respond({ groups: [], matched: 0, accounting: {} });

    await db().aggregate({
      collection: 'deals',
      measures: [
        { aggregate: 'sum_product', field: 'amount', by: 'probability', byScale: 100, as: 'weighted' },
        { aggregate: 'sum', field: 'amount', as: 'total' },
      ],
    });

    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(JSON.parse(calls[calls.length - 1][1].body).measures).toEqual([
      { aggregate: 'sum_product', field: 'amount', by: 'probability', by_scale: 100, as: 'weighted' },
      { aggregate: 'sum', field: 'amount', as: 'total' },
    ]);
  });

  it('hands exact decimals through as strings, never as numbers', async () => {
    respond({
      groups: [
        {
          category: '',
          values: { total: 0.3, weighted: null },
          exact: { total: '0.30', weighted: null },
        },
      ],
      matched: 3,
      accounting: {
        weighted: {
          counted: 0,
          skipped: 3,
          skipped_reason: 'missing',
          skipped_by_field: { amount: 0, probability: 3 },
        },
      },
    });

    const r = await db().aggregate({
      collection: 'deals',
      measures: [
        { aggregate: 'sum', field: 'amount', as: 'total' },
        { aggregate: 'sum_product', field: 'amount', by: 'probability', as: 'weighted' },
      ],
    });

    expect(r.groups[0].exact.total).toBe('0.30');
    expect(typeof r.groups[0].exact.total).toBe('string');
    expect(r.groups[0].exact.weighted).toBeNull();
    expect(r.groups[0].values.total).toBe(0.3);
    expect(r.accounting.weighted.skippedByField).toEqual({ amount: 0, probability: 3 });
    expect(r.accounting.total).toBeUndefined();
  });

  it('answers an empty exact against an API from before exact totals', async () => {
    respond({ groups: [{ category: '', values: { n: 4 } }], matched: 4, accounting: {} });

    const r = await db().aggregate({
      collection: 'orders',
      measures: [{ aggregate: 'count', as: 'n' }],
    });

    expect(r.groups[0].exact).toEqual({});
    expect(r.groups[0].values.n).toBe(4);
  });

  // C6: derived values and comparison with the previous period.
  it('sends derived values and a comparison as the API reads them', async () => {
    respond({ groups: [], matched: 0, accounting: {} });

    await db().aggregate({
      collection: 'sales',
      measures: [{ aggregate: 'sum', field: 'amount', as: 'revenue' }],
      derived: [
        { as: 'share', op: 'share_of_total', a: 'revenue' },
        { as: 'growth', op: 'percent_change', a: 'revenue', b: { measure: 'revenue', period: 'previous' } },
      ],
      compare: { field: 'paid_at', period: { lastDays: 7 }, timezone: 'Africa/Accra' },
    });

    const calls = (global.fetch as jest.Mock).mock.calls;
    const body = JSON.parse(calls[calls.length - 1][1].body);
    expect(body.derived).toEqual([
      { as: 'share', op: 'share_of_total', a: 'revenue' },
      { as: 'growth', op: 'percent_change', a: 'revenue', b: { measure: 'revenue', period: 'previous' } },
    ]);
    expect(body.compare).toEqual({ field: 'paid_at', period: { last_days: 7 }, timezone: 'Africa/Accra' });
  });

  it('a calendar period is sent as its name, and neither key is sent when absent', async () => {
    respond({ groups: [], matched: 0, accounting: {} });
    await db().aggregate({
      collection: 'sales',
      measures: [{ aggregate: 'count', as: 'n' }],
      compare: { field: 'created_at', period: 'month', timezone: 'Africa/Accra' },
    });
    let calls = (global.fetch as jest.Mock).mock.calls;
    expect(JSON.parse(calls[calls.length - 1][1].body).compare.period).toBe('month');

    respond({ groups: [], matched: 0, accounting: {} });
    await db().aggregate({ collection: 'sales', measures: [{ aggregate: 'count', as: 'n' }] });
    calls = (global.fetch as jest.Mock).mock.calls;
    const body = JSON.parse(calls[calls.length - 1][1].body);
    expect('derived' in body).toBe(false);
    expect('compare' in body).toBe(false);
  });

  it('maps the previous window, the derived values and what was compared', async () => {
    respond({
      groups: [
        {
          category: '',
          values: { revenue: 150 },
          exact: { revenue: '150' },
          previous: { values: { revenue: 100 }, exact: { revenue: '100' } },
          derived: { growth: { value: '0.5' }, fresh: { value: null, reason: 'new' } },
        },
      ],
      matched: 2,
      accounting: { revenue: { counted: 2, skipped: 0 } },
      periods: {
        current: { from: '2026-12-01T00:00:00Z', to: '2026-12-05T15:30:00Z' },
        previous: { from: '2026-11-01T00:00:00Z', to: '2026-11-05T15:30:00Z' },
        partial: true,
      },
      previous_matched: 2,
      previous_accounting: { revenue: { counted: 1, skipped: 1, skipped_reason: 'missing' } },
      has_prior_data: true,
    });

    const r = await db().aggregate({
      collection: 'sales',
      measures: [{ aggregate: 'sum', field: 'amount', as: 'revenue' }],
      compare: { field: 'paid_at', period: 'month', timezone: 'Africa/Accra' },
    });

    const g = r.groups[0];
    expect(g.previous?.exact.revenue).toBe('100');
    expect(g.previous?.values.revenue).toBe(100);
    expect(g.derived?.growth).toEqual({ value: '0.5' });
    expect(g.derived?.fresh).toEqual({ value: null, reason: 'new' });
    expect(r.periods?.partial).toBe(true);
    expect(r.periods?.previous.to).toBe('2026-11-05T15:30:00Z');
    expect(r.previousMatched).toBe(2);
    expect(r.previousAccounting?.revenue).toEqual({ counted: 1, skipped: 1, skippedReason: 'missing' });
    expect(r.hasPriorData).toBe(true);
  });

  it('without a comparison, none of its parts appear', async () => {
    respond({ groups: [{ category: '', values: { n: 4 }, exact: { n: '4' } }], matched: 4, accounting: {} });
    const r = await db().aggregate({ collection: 'sales', measures: [{ aggregate: 'count', as: 'n' }] });
    expect('previous' in r.groups[0]).toBe(false);
    expect('derived' in r.groups[0]).toBe(false);
    expect('periods' in r).toBe(false);
    expect('hasPriorData' in r).toBe(false);
  });
});
