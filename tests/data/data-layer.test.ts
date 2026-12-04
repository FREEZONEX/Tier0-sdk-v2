import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { REBUILD_INTERVAL_MS, type EnsureResult } from '../../src/data/bootstrap.js';
import {
  batchRecordIds,
  compileCollection,
  createDataClient,
  DataError,
  defineCollection,
  runDetached,
  runWithAbortSignal,
  type DataClientConfig,
} from '../../src/data/index.js';
import { UnsV2Error } from '../../src/uns-v2/client.js';

const orders = defineCollection({
  alias: 'orders',
  name: '生产工单',
  schema: z.object({ code: z.string(), status: z.enum(['OPEN', 'DONE']), qty: z.number().int().optional() }),
  indexes: [{ path: 'code', unique: true }],
  seed: [
    { _id: 'o-1', code: 'A-1', status: 'OPEN' },
    { _id: 'o-2', code: 'A-2', status: 'DONE' },
  ],
});
const lines = defineCollection({
  alias: 'lines',
  name: '工单明细',
  schema: z.object({ orderId: z.string(), sku: z.string() }),
  seed: [{ _id: 'l-1', orderId: 'o-1', sku: 'S' }],
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Sent {
  url: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Reply = { status?: number; body: unknown } | ((sent: Sent) => { status?: number; body: unknown });

/** Mock UNS: replies are queued per path suffix (after /openapi/v2); the last one repeats. */
function mockUns(routes: Record<string, Reply | Reply[]>) {
  const sent: Sent[] = [];
  const queues = new Map(Object.entries(routes).map(([path, reply]) => [path, Array.isArray(reply) ? [...reply] : [reply]]));
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const path = url.slice(url.indexOf('/openapi/v2') + '/openapi/v2'.length);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [key.toLowerCase(), value]));
    const entry: Sent = { url, path, headers, body: JSON.parse(String(init?.body ?? '{}')) };
    sent.push(entry);
    const queue = queues.get(path);
    if (!queue) return new Response(JSON.stringify(failure(404, 'NOT_FOUND', null, `no mock for ${path}`).body), { status: 404 });
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    const reply = typeof next === 'function' ? next(entry) : next;
    return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof globalThis.fetch;
  return { fetch, sent, calls: (path: string) => sent.filter(entry => entry.path === path) };
}

const ok = (data: unknown) => ({ body: { code: 200, msg: 'ok', requestId: 'req-1', data } });

/**
 * UNS error envelope; `error.reason` repeats the message text, App data-access refusals add a stable `data.reason`.
 * Safe errors carry `afterMs: 0` so the data layer's retries do not wait in tests.
 */
function failure(status: number, code: string, data: Record<string, unknown> | null = null, msg = code, safe = status === 503, execution = 'rolledBack') {
  return {
    status,
    body: {
      code: status,
      msg,
      requestId: 'req-err',
      data,
      error: { code, reason: msg, details: [], execution, retry: safe ? { safe: true, afterMs: 0 } : { safe: false } },
    },
  };
}
const fail = (status: number, code: string, data: Record<string, unknown> | null = null, msg = code) => failure(status, code, data, msg);
const fault = (status: number, code: string, message: string, data: Record<string, unknown> | null = null, safe = false) =>
  failure(status, code, data, message, safe);

const NOT_GRANTED = fault(403, 'FORBIDDEN', 'App has no permission for this Collection operation', {
  reason: 'COLLECTION_NOT_GRANTED',
  collectionId: 'c-orders',
  permission: 'record:read',
});
const GONE = fault(404, 'NOT_FOUND', 'object not found', { reason: 'COLLECTION_NOT_FOUND', collectionId: 'c-lines' });
const NO_UNS_DELETE = fault(403, 'FORBIDDEN', 'App has no permission for this Collection operation', {
  reason: 'APP_PERMISSION_MISSING',
  collectionId: 'c-orders',
  permission: 'record:delete',
  missingPermission: 'uns.delete',
});

function ensured(...results: Partial<EnsureResult>[]) {
  return ok({
    appId: 'app-1',
    results: results.map(result => ({ revision: 1, status: 'unchanged', ignored: [], warnings: [], indexStatus: [], ...result })),
  });
}

const silent = { info() {}, warn() {}, error() {} };

function client(mock: ReturnType<typeof mockUns>, overrides: Partial<DataClientConfig> = {}) {
  return createDataClient({
    collections: [orders, lines],
    fetch: mock.fetch,
    apiHost: 'http://gw.local:8795/',
    apiKey: 'sk-app',
    environment: 'preview',
    logger: silent,
    ...overrides,
  });
}

async function failed(promise: Promise<unknown>): Promise<DataError> {
  const error = await promise.then(() => undefined, (cause: unknown) => cause);
  expect(error, String(error)).toBeInstanceOf(DataError);
  return error as DataError;
}

const ENSURE = '/uns/app/collections/ensure';
const BOTH_UNCHANGED = ensured({ alias: 'orders', collectionId: 'c-orders' }, { alias: 'lines', collectionId: 'c-lines' });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('transport', () => {
  it('sends each actual business path unchanged, including shared ancestor scopes', async () => {
    const lineOrders = defineCollection({ alias: 'line_orders', name: '产线工单', directoryPath: ['苏州工厂', '装配一线'], schema: z.object({ code: z.string() }) });
    const siteMaterials = defineCollection({ alias: 'site_materials', name: '工厂物料', directoryPath: ['苏州工厂'], schema: z.object({ code: z.string() }) });
    const mock = mockUns({ [ENSURE]: ensured(
      { alias: 'line_orders', collectionId: 'c-line', status: 'created' },
      { alias: 'site_materials', collectionId: 'c-site', status: 'created' },
    ) });
    await client(mock, { collections: [lineOrders, siteMaterials] }).ensure();
    expect(mock.calls(ENSURE)).toHaveLength(1);
    expect(mock.calls(ENSURE)[0].body.collections).toEqual([
      expect.objectContaining({ alias: 'line_orders', directoryPath: ['苏州工厂', '装配一线'] }),
      expect.objectContaining({ alias: 'site_materials', directoryPath: ['苏州工厂'] }),
    ]);
  });

  it('propagates a missing new-collection directory error instead of retrying in an App folder', async () => {
    const mock = mockUns({ [ENSURE]: fail(400, 'INVALID_REQUEST', { field: 'directoryPath' }, 'directoryPath is required for a new collection') });
    await expect(client(mock).ensure()).rejects.toMatchObject({ code: 'INVALID_REQUEST', details: { field: 'directoryPath' } });
    expect(mock.calls(ENSURE)).toHaveLength(1);
    expect(mock.calls(ENSURE)[0].body.collections).toEqual([compileCollection(orders), compileCollection(lines)]);
  });
  it('sends explicit numeric formats for new collection fields, including nested arrays', async () => {
    const measurements = defineCollection({
      alias: 'measurements',
      name: '设备测量',
      schema: z.object({
        amount: z.number().min(0).optional(),
        count: z.number().int(),
        readings: z.array(z.object({ value: z.number().meta({ format: 'float' }) })),
        totals: z.array(z.number()),
      }),
    });
    const mock = mockUns({ [ENSURE]: ensured({ alias: 'measurements', collectionId: 'c-measurements', status: 'created' }) });
    await client(mock, { collections: [measurements] }).ensure();
    expect(mock.calls(ENSURE)).toHaveLength(1);
    expect(mock.calls(ENSURE)[0].body).toMatchObject({
      collections: [{
        alias: 'measurements',
        recordSchema: {
          properties: {
            amount: { type: 'number', format: 'double', minimum: 0 },
            count: { type: 'integer', format: 'int32' },
            readings: { items: { properties: { value: { type: 'number', format: 'float' } } } },
            totals: { items: { type: 'number', format: 'double' } },
          },
        },
      }],
    });
  });


  it('sends the App key through the SDK client and unwraps the envelope', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records:count': ok({ count: 7, capped: false }) });
    expect(await client(mock).collection(orders).countDocuments({ status: 'OPEN' })).toEqual({ count: 7, capped: false });
    const count = mock.calls('/uns/collections/c-orders/records:count')[0];
    expect(count.url).toBe('http://gw.local:8795/openapi/v2/uns/collections/c-orders/records:count');
    expect(count.headers['x-api-key']).toBe('sk-app');
    expect(count.body).toEqual({ collectionId: 'c-orders', filter: { status: 'OPEN' } });
  });

  it('maps UNS errors to DataError statuses and hints', async () => {
    const run = (reply: Reply, action: (data: ReturnType<typeof client>) => Promise<unknown>) => {
      const mock = mockUns({
        [ENSURE]: BOTH_UNCHANGED,
        '/uns/collections/c-orders/records': reply,
        '/uns/collections/c-orders/records:deleteOne': reply,
      });
      return failed(action(client(mock)));
    };
    const insert = (data: ReturnType<typeof client>) => data.collection(orders).insertOne({ code: 'A', status: 'OPEN' });

    const duplicate = await run(fail(409, 'DUPLICATE_KEY'), insert);
    expect(duplicate).toMatchObject({ status: 409, code: 'DUPLICATE_KEY', requestId: 'req-err', upstreamStatus: 409 });
    expect(duplicate.cause).toBeInstanceOf(UnsV2Error);

    expect((await run(fail(401, 'UNAUTHORIZED'), insert)).status).toBe(502);

    const noDelete = await run(NO_UNS_DELETE, data => data.collection(orders).deleteOne({ _id: 'o-1' }));
    expect(noDelete).toMatchObject({ status: 403, reason: 'APP_PERMISSION_MISSING' });
    expect(noDelete.message).toMatch(/uns\.delete/);
    expect((noDelete.cause as UnsV2Error).data).toMatchObject({ reason: 'APP_PERMISSION_MISSING' });
    // The hint follows data.reason, not the operation: a delete refused for another reason does not blame uns.delete.
    const deleteNotGranted = await run(NOT_GRANTED, data => data.collection(orders).deleteOne({ _id: 'o-1' }));
    expect(deleteNotGranted.reason).toBe('COLLECTION_NOT_GRANTED');
    expect(deleteNotGranted.message).not.toMatch(/uns\.delete/);
    expect(deleteNotGranted.message).toMatch(/appDataPolicyUpdate/);
    expect(deleteNotGranted.message).not.toMatch(/workspace admin/);

    const notReady = await run(failure(503, 'APP_NOT_READY', null, 'hosted App is not ready', true, 'notStarted'), insert);
    expect(notReady).toMatchObject({ status: 503, upstreamStatus: 503, execution: 'notStarted', retry: { safe: true }, attempts: 3 });
    expect(notReady.message).toMatch(/retry shortly/);
    const denied = await run(fault(403, 'FORBIDDEN', 'employee cannot access this Record'), insert);
    expect(denied).toMatchObject({ status: 403, execution: 'rolledBack', retry: { safe: false }, attempts: 1, outcomeUnknown: false });
    // Platform states are 503 for the App's caller whatever UNS answered.
    expect(await run(failure(409, 'CREDENTIAL_CHANGED', null, 'key changed', true), insert)).toMatchObject({ status: 503, upstreamStatus: 409 });
    expect(await run(fail(503, 'TEMPORARILY_UNAVAILABLE'), insert)).toMatchObject({ status: 503, retry: { safe: true } });
    const unknown = await run(failure(503, 'OUTCOME_UNKNOWN', null, 'commit unconfirmed', false, 'unknown'), insert);
    expect(unknown).toMatchObject({ status: 503, execution: 'unknown', outcomeUnknown: true, attempts: 1 });
    const slow = await run({ ...fail(504, 'QUERY_TIMEOUT'), body: { ...fail(504, 'QUERY_TIMEOUT').body, error: { ...fail(504, 'QUERY_TIMEOUT').body.error, repair: 'add an indexed filter' } } }, insert);
    expect(slow).toMatchObject({ status: 503, code: 'QUERY_TIMEOUT' });
    expect(slow.message).toMatch(/Narrow the query/);

    const archivedQuota = await run(fail(409, 'APP_QUOTA_EXCEEDED', { resource: 'archivedCollections', limit: 64 }), insert);
    expect(archivedQuota.status).toBe(409);
    expect(archivedQuota.details.resource).toBe('archivedCollections');
    expect(archivedQuota.message).toMatch(/archived collection quota.*Server limit: 64/);
    expect((await run(fail(409, 'APP_QUOTA_EXCEEDED', { resource: 'indexes' }), insert)).message).toMatch(/index quota/);
    for (const limit of [64, 128]) expect((await run(fail(409, 'APP_QUOTA_EXCEEDED', { resource: 'collections', limit }), insert)).message).toContain(`Server limit: ${limit}`);

    const tooLarge = await run(fail(409, 'COLLECTION_TOO_LARGE', { records: 2500, maxRecords: 2000 }), insert);
    expect(tooLarge.details.maxRecords).toBe(2000);
    expect(tooLarge.message).toMatch(/at most 2000 records/);
  });

  it('reports network failures without the gateway address, and missing configuration', async () => {
    const down = createDataClient({
      collections: [orders],
      fetch: (async () => {
        throw new TypeError('connect ECONNREFUSED');
      }) as typeof fetch,
      apiHost: 'http://secret-gw.internal:8795',
      apiKey: 'k',
      logger: silent,
    });
    const unreachable = await failed(down.ensure());
    // ensure is a mutation: without an answer its outcome is unknown and it is not resent.
    expect(unreachable).toMatchObject({ code: 'DATA_UNREACHABLE', status: 503, execution: 'unknown', retry: { safe: false }, outcomeUnknown: true, attempts: 1 });
    expect(unreachable.message).not.toMatch(/secret-gw/);

    vi.stubEnv('TIER0_API_HOST', '');
    vi.stubEnv('TIER0_API_KEY', '');
    const unconfigured = createDataClient({ collections: [orders], logger: silent });
    expect(await failed(unconfigured.ensure())).toMatchObject({ code: 'DATA_NOT_CONFIGURED', status: 503 });
    const keyless = createDataClient({ collections: [orders], apiHost: 'http://gw.local', logger: silent });
    expect(await failed(keyless.ensure())).toMatchObject({ code: 'DATA_NOT_CONFIGURED' });
  });

  it('treats unenveloped 502/503/504 from the gateway as unavailability, resending only reads', async () => {
    const html = (status: number) => ({ status, body: `<html><body>${status} Service Temporarily Unavailable</body></html>` });
    const ensure = await failed(client(mockUns({ [ENSURE]: html(503) })).ensure());
    expect(ensure).toMatchObject({ code: 'HTTP_503', status: 503, upstreamStatus: 503, retry: { safe: false }, outcomeUnknown: true, attempts: 1 });
    expect(ensure.message).toMatch(/write outcome is unknown/);

    const flaky = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records:count': html(502) });
    const read = await failed(client(flaky).collection(orders).countDocuments());
    expect(read).toMatchObject({ code: 'HTTP_502', status: 503, upstreamStatus: 502, execution: 'rolledBack', retry: { safe: true }, outcomeUnknown: false, attempts: 3 });
    expect(flaky.calls('/uns/collections/c-orders/records:count')).toHaveLength(3);

    const legacy = await failed(client(mockUns({ [ENSURE]: { status: 504, body: { code: 504, msg: 'gateway timeout' } } })).ensure());
    expect(legacy).toMatchObject({ code: 'HTTP_504', status: 503, outcomeUnknown: true });

    // UNS v2 answers other errors with its envelope; an unenveloped one stays a bad response.
    const unenveloped = await failed(client(mockUns({ [ENSURE]: { status: 401, body: { code: 401, msg: 'unauthorized' } } })).ensure());
    expect(unenveloped).toMatchObject({ code: 'DATA_BAD_RESPONSE', status: 502, retry: { safe: false } });
  });

  it('marks a timed-out write as outcome unknown', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED });
    const stalled = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith('/records') ? new Promise<Response>(() => undefined) : mock.fetch(input, init)) as typeof fetch;
    const error = await failed(client(mock, { fetch: stalled, transportTimeoutMs: 20 }).collection(orders).insertOne({ code: 'A', status: 'OPEN' }));
    expect(error).toMatchObject({ code: 'DATA_TIMEOUT', status: 503, execution: 'unknown', retry: { safe: false }, outcomeUnknown: true, attempts: 1 });
    expect(error.message).toMatch(/write outcome is unknown/);
  });
});

describe('call policy', () => {
  const COUNT = '/uns/collections/c-orders/records:count';
  const INSERT = '/uns/collections/c-orders/records';
  const busy = () => failure(429, 'OVERLOADED', null, 'overloaded', true, 'notStarted') as { status: number; body: { error: Record<string, unknown> } };
  const busyAfter = (afterMs: number) => {
    const reply = busy();
    return { ...reply, body: { ...reply.body, error: { ...reply.body.error, retry: { safe: true, afterMs } } } };
  };

  it('resends a read that UNS marks safe, after retry.afterMs', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [COUNT]: [busyAfter(30), ok({ count: 3, capped: false })] });
    const started = Date.now();
    expect(await client(mock).collection(orders).countDocuments()).toEqual({ count: 3, capped: false });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(mock.calls(COUNT)).toHaveLength(2);
  });

  it('resends a safe write with the same generated idempotency key, and keeps an explicit key', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [INSERT]: [busy(), ok({ insertedId: 'o-1' }), ok({ insertedId: 'o-2' }), ok({ insertedId: 'o-3' })] });
    const handle = client(mock).collection(orders);
    await handle.insertOne({ code: 'A', status: 'OPEN' });
    await handle.insertOne({ code: 'B', status: 'OPEN' });
    await handle.insertOne({ code: 'C', status: 'OPEN' }, { idempotencyKey: 'order-C' });
    const keys = mock.calls(INSERT).map(sent => sent.body.idempotencyKey);
    expect(keys).toHaveLength(4);
    expect(keys[0]).toMatch(UUID);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toMatch(UUID);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[3]).toBe('order-C');
  });

  it('never resends a write UNS does not mark safe, nor waits longer than 5 s', async () => {
    const conflict = mockUns({ [ENSURE]: BOTH_UNCHANGED, [INSERT]: fail(409, 'DUPLICATE_KEY') });
    expect(await failed(client(conflict).collection(orders).insertOne({ code: 'A', status: 'OPEN' }))).toMatchObject({ code: 'DUPLICATE_KEY', attempts: 1 });
    expect(conflict.calls(INSERT)).toHaveLength(1);

    const later = mockUns({ [ENSURE]: BOTH_UNCHANGED, [COUNT]: busyAfter(60_000) });
    expect(await failed(client(later).collection(orders).countDocuments())).toMatchObject({
      status: 429, code: 'OVERLOADED', retry: { safe: true, afterMs: 60_000 }, attempts: 1,
    });
    expect(later.calls(COUNT)).toHaveLength(1);
  });

  it('keeps at most six data requests in flight per process', async () => {
    let active = 0;
    let peak = 0;
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED });
    const slow = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith(':count')) return mock.fetch(input, init);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      return new Response(JSON.stringify(ok({ count: 1, capped: false }).body));
    }) as typeof fetch;
    const one = client(mock, { fetch: slow });
    const two = client(mock, { fetch: slow });
    await one.ensure();
    await two.ensure();
    const counts = await Promise.all(Array.from({ length: 20 }, (_, index) => (index % 2 ? one : two).collection(orders).countDocuments()));
    expect(counts).toEqual(Array(20).fill({ count: 1, capped: false }));
    expect(peak).toBe(6);
  });
});

describe('call deadline and cancellation', () => {
  const COUNT = '/uns/collections/c-orders/records:count';
  const INSERT = '/uns/collections/c-orders/records';

  /** A fetch whose :count requests hang until released; everything else goes to `mock`. */
  function holding(mock: ReturnType<typeof mockUns>) {
    const pending: (() => void)[] = [];
    let held = 0;
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith(':count')) return mock.fetch(input, init);
      held += 1;
      await new Promise<void>(resolve => pending.push(resolve));
      return new Response(JSON.stringify(ok({ count: 1, capped: false }).body));
    }) as typeof globalThis.fetch;
    return { fetch, release: () => pending.splice(0).forEach(resolve => resolve()), held: () => held };
  }

  /** Fills the 6 request slots of the process while `run` executes. */
  async function withFullGate(mock: ReturnType<typeof mockUns>, run: () => Promise<void>) {
    const hold = holding(mock);
    const busy = client(mock, { fetch: hold.fetch });
    await busy.ensure();
    const held = Array.from({ length: 6 }, () => busy.collection(orders).countDocuments());
    try {
      await vi.waitFor(() => expect(hold.held()).toBe(6));
      await run();
    } finally {
      hold.release();
      await Promise.all(held);
    }
  }

  it('drops a call that waits out its deadline in the queue, unsent', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [INSERT]: ok({ insertedId: 'o-1' }) });
    const late = client(mock, { transportTimeoutMs: 30 });
    await late.ensure();
    await withFullGate(mock, async () => {
      const error = await failed(late.collection(orders).insertOne({ code: 'A', status: 'OPEN' }));
      expect(error).toMatchObject({ code: 'DATA_OVERLOADED', status: 503, execution: 'notStarted', retry: { safe: true }, attempts: 0, outcomeUnknown: false });
      expect(error.idempotencyKey).toMatch(UUID);
    });
    expect(mock.calls(INSERT)).toHaveLength(0);
  });

  it('never sends a queued call whose business request was aborted', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [INSERT]: ok({ insertedId: 'o-1' }) });
    const data = client(mock);
    await data.ensure();
    await withFullGate(mock, async () => {
      const controller = new AbortController();
      const queued = runWithAbortSignal(controller.signal, () => data.collection(orders).insertOne({ code: 'A', status: 'OPEN' }));
      controller.abort();
      expect(await failed(queued)).toMatchObject({ code: 'DATA_ABORTED', status: 499, execution: 'notStarted', retry: { safe: false } });
    });
    expect(mock.calls(INSERT)).toHaveLength(0);
  });

  it('counts retries against the deadline of the call', async () => {
    const busy = failure(503, 'TEMPORARILY_UNAVAILABLE', null, 'busy', true);
    const slow = { ...busy, body: { ...busy.body, error: { ...busy.body.error, retry: { safe: true, afterMs: 200 } } } };
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [COUNT]: slow });
    const data = client(mock, { transportTimeoutMs: 100 });
    await data.ensure();
    expect(await failed(data.collection(orders).countDocuments())).toMatchObject({ code: 'TEMPORARILY_UNAVAILABLE', attempts: 1 });
    expect(mock.calls(COUNT)).toHaveLength(1);
  });

  it('exposes the idempotency key of a write whose outcome is unknown', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [INSERT]: failure(503, 'OUTCOME_UNKNOWN', null, 'commit unconfirmed', false, 'unknown') });
    const error = await failed(client(mock).collection(orders).insertOne({ code: 'A', status: 'OPEN' }));
    expect(error.outcomeUnknown).toBe(true);
    expect(error.idempotencyKey).toBe(mock.calls(INSERT)[0].body.idempotencyKey);
    const explicit = await failed(client(mock).collection(orders).insertOne({ code: 'B', status: 'OPEN' }, { idempotencyKey: 'order-B' }));
    expect(explicit.idempotencyKey).toBe('order-B');
  });
});

describe('bootstrap', () => {
  it('reports an ignored location change separately and continues using the existing collection', async () => {
    const info = vi.fn();
    const warn = vi.fn();
    const mock = mockUns({ [ENSURE]: ensured({
      alias: 'orders', collectionId: 'existing-orders', status: 'unchanged',
      ignored: [{ path: 'directoryPath', reason: 'DIRECTORY_PATH_NOT_APPLIED' }],
    }) });
    const state = await client(mock, { collections: [orders], logger: { ...silent, info, warn } }).ensure();
    expect(state.collectionIds.get('orders')).toBe('existing-orders');
    expect(info).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('ensure keeps existing collection locations'));
  });
  it('ensures every declaration in one batch, once', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records:count': ok({ count: 1, capped: false }), '/uns/collections/c-lines/records:count': ok({ count: 2, capped: false }) });
    const data = client(mock);
    await Promise.all([data.collection(orders).countDocuments(), data.collection('lines').countDocuments(), data.collection(orders).countDocuments()]);
    const calls = mock.calls(ENSURE);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ collections: [compileCollection(orders), compileCollection(lines)] });
    expect((calls[0].body.collections as { indexes: unknown }[])[0].indexes).toEqual([{ path: 'code', unique: true }]);
  });

  it('does not cache a failed ensure', async () => {
    const mock = mockUns({
      // The call itself is resent twice; the third failure surfaces.
      [ENSURE]: [...Array(3).fill(failure(503, 'APP_NOT_READY', null, 'hosted App is not ready', true, 'notStarted')), BOTH_UNCHANGED],
      '/uns/collections/c-orders/records:count': ok({ count: 0, capped: false }),
    });
    const data = client(mock);
    await expect(data.collection(orders).countDocuments()).rejects.toThrow(/hosted App is not ready/);
    expect(await data.collection(orders).countDocuments()).toEqual({ count: 0, capped: false });
    expect(mock.calls(ENSURE)).toHaveLength(4);
  });

  it('writes seeds only for collections ensure created', async () => {
    const mock = mockUns({
      [ENSURE]: ensured({ alias: 'orders', collectionId: 'c-orders', status: 'created' }, { alias: 'lines', collectionId: 'c-lines', status: 'widened' }),
      '/uns/collections/c-orders/records:bulkWrite': ok({ insertedCount: 2, insertedIds: { 0: 'o-1', 1: 'o-2' }, status: 'committed', replayed: false }),
    });
    await client(mock).ensure();
    const inserts = mock.sent.filter(entry => entry.path.endsWith('records:bulkWrite'));
    expect(inserts).toHaveLength(1);
    const { idempotencyKey, ...body } = inserts[0].body;
    expect(String(idempotencyKey)).toMatch(/^seed-[0-9a-f]{40}-0$/);
    expect(body).toEqual({
      collectionId: 'c-orders',
      operations: [
        { insertOne: { id: 'o-1', data: { code: 'A-1', status: 'OPEN' } } },
        { insertOne: { id: 'o-2', data: { code: 'A-2', status: 'DONE' } } },
      ],
      ordered: true,
      atomic: true,
    });
  });

  it('writes large seeds in 200-document chunks and retries a chunk with the same key', async () => {
    const big = defineCollection({
      alias: 'big',
      name: '批量记录',
      schema: z.object({ n: z.number().int() }),
      seed: Array.from({ length: 450 }, (_, n) => ({ _id: `b-${n}`, n })),
    });
    const mock = mockUns({
      [ENSURE]: ensured({ alias: 'big', collectionId: 'c-big', status: 'created' }),
      '/uns/collections/c-big/records:bulkWrite': [
        ok({ insertedCount: 200 }),
        fail(503, 'TEMPORARILY_UNAVAILABLE'),
        ok({ insertedCount: 200, replayed: true }),
        ok({ insertedCount: 50 }),
      ],
    });
    const errors: unknown[] = [];
    await client(mock, { collections: [big], logger: { ...silent, error: (...args: unknown[]) => errors.push(args) } }).ensure();
    const chunks = mock.calls('/uns/collections/c-big/records:bulkWrite');
    expect(chunks.map(entry => (entry.body.operations as unknown[]).length)).toEqual([200, 200, 200, 50]);
    expect(chunks.map(entry => String(entry.body.idempotencyKey).split('-').pop())).toEqual(['0', '1', '1', '2']);
    expect((chunks[3].body.operations as { insertOne: { id: string } }[])[0].insertOne.id).toBe('b-400');
    expect(errors).toHaveLength(0);
  });

  it('replays a seed chunk whose outcome is unknown with the same key after a wait', async () => {
    const mock = mockUns({
      [ENSURE]: ensured({ alias: 'orders', collectionId: 'c-orders', status: 'created' }, { alias: 'lines', collectionId: 'c-lines' }),
      '/uns/collections/c-orders/records:bulkWrite': [failure(503, 'OUTCOME_UNKNOWN', null, 'commit unconfirmed', false, 'unknown'), ok({ insertedCount: 2, replayed: true })],
    });
    const started = Date.now();
    await client(mock).ensure();
    const chunks = mock.calls('/uns/collections/c-orders/records:bulkWrite');
    expect(chunks).toHaveLength(2);
    expect(chunks[1].body.idempotencyKey).toBe(chunks[0].body.idempotencyKey);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it('logs a failed seed and keeps serving', async () => {
    const errors: unknown[] = [];
    const mock = mockUns({
      [ENSURE]: ensured({ alias: 'orders', collectionId: 'c-orders', status: 'created' }, { alias: 'lines', collectionId: 'c-lines', status: 'created' }),
      '/uns/collections/c-orders/records:bulkWrite': fail(409, 'DUPLICATE_KEY'),
      '/uns/collections/c-lines/records:bulkWrite': ok({ insertedCount: 1, insertedIds: { 0: 'l-1' } }),
    });
    const state = await client(mock, { logger: { ...silent, error: (...args: unknown[]) => errors.push(args) } }).ensure();
    expect(state.collectionIds.get('lines')).toBe('c-lines');
    expect(errors).toHaveLength(1);
    expect(mock.calls('/uns/collections/c-lines/records:bulkWrite')).toHaveLength(1);
  });

  it('logs atomic seed writeErrors instead of reporting a failed bulk receipt as seeded', async () => {
    const errors: unknown[] = [];
    const infos: unknown[] = [];
    const mock = mockUns({
      [ENSURE]: ensured({ alias: 'orders', collectionId: 'c-orders', status: 'created' }, { alias: 'lines', collectionId: 'c-lines' }),
      '/uns/collections/c-orders/records:bulkWrite': ok({ status: 'failed', insertedCount: 0, writeErrors: [{ index: 1, code: 'DUPLICATE_KEY' }] }),
    });
    await client(mock, { logger: { ...silent, info: (...args: unknown[]) => infos.push(args), error: (...args: unknown[]) => errors.push(args) } }).ensure();
    expect(errors).toHaveLength(1);
    expect(infos.some(info => String(info).includes('seeded'))).toBe(false);
    expect(mock.calls('/uns/collections/c-orders/records:bulkWrite')).toHaveLength(1);
  });

  it('throws SCHEMA_CONFLICT in preview', async () => {
    const conflict = fail(409, 'SCHEMA_CONFLICT', { conflicts: [{ alias: 'orders', collectionId: 'c-orders', path: 'qty', reason: 'integer vs string' }] });
    const error = await failed(client(mockUns({ [ENSURE]: conflict })).ensure());
    expect(error.code).toBe('SCHEMA_CONFLICT');
    expect(error.message).toMatch(/orders\.qty/);
  });

  it('serves conflicting collections by their existing ID in a deployment', async () => {
    const logged: unknown[] = [];
    const mock = mockUns({
      [ENSURE]: [
        fail(409, 'SCHEMA_CONFLICT', { conflicts: [{ alias: 'orders', collectionId: 'c-orders', path: 'qty', reason: 'type' }] }),
        ensured({ alias: 'lines', collectionId: 'c-lines' }),
      ],
      '/uns/collections/c-orders/records:count': ok({ count: 3, capped: false }),
    });
    const data = client(mock, { environment: 'deployed', logger: { ...silent, error: (...args: unknown[]) => logged.push(args) } });
    expect(await data.collection(orders).countDocuments()).toEqual({ count: 3, capped: false });
    const [first, retry] = mock.calls(ENSURE);
    expect(first.body.collections as unknown[]).toHaveLength(2);
    expect((retry.body.collections as { alias: string }[]).map(item => item.alias)).toEqual(['lines']);
    expect(logged).toHaveLength(1);
  });

  it('keeps removing conflicting declarations until the rest ensures', async () => {
    const mock = mockUns({
      [ENSURE]: [
        fail(409, 'SCHEMA_CONFLICT', { conflicts: [{ alias: 'orders', collectionId: 'c-orders', path: 'qty' }] }),
        fail(409, 'SCHEMA_CONFLICT', { conflicts: [{ alias: 'lines', collectionId: 'c-lines', path: 'sku' }] }),
      ],
    });
    const state = await client(mock, { environment: 'deployed' }).ensure();
    expect(mock.calls(ENSURE)).toHaveLength(2);
    expect(state.collectionIds.get('orders')).toBe('c-orders');
    expect(state.collectionIds.get('lines')).toBe('c-lines');

    const opaque = mockUns({ [ENSURE]: fail(409, 'SCHEMA_CONFLICT', { conflicts: [] }) });
    expect((await failed(client(opaque, { environment: 'deployed' }).ensure())).code).toBe('SCHEMA_CONFLICT');
  });

  it('explains JOIN_UNSUPPORTED conflicts like any SCHEMA_CONFLICT', async () => {
    const conflict = fail(409, 'SCHEMA_CONFLICT', {
      conflicts: [
        { alias: 'orders', collectionId: 'c-orders', path: '', reason: 'JOIN_UNSUPPORTED' },
        { alias: 'lines', collectionId: 'c-lines', path: 'sku', reason: 'TYPE_CONFLICT' },
      ],
    });
    const error = await failed(client(mockUns({ [ENSURE]: conflict })).ensure());
    expect(error.code).toBe('SCHEMA_CONFLICT');
    expect(error.message).toMatch(/orders: JOIN_UNSUPPORTED — .*schema:replace/);
    expect(error.message).toMatch(/lines\.sku: TYPE_CONFLICT — .*type cannot change/);

    const state = await client(mockUns({ [ENSURE]: conflict }), { environment: 'deployed' }).ensure();
    expect(state.collectionIds.get('orders')).toBe('c-orders');
    expect(state.collectionIds.get('lines')).toBe('c-lines');
    expect(state.conflicts.map(entry => entry.reason)).toEqual(['JOIN_UNSUPPORTED', 'TYPE_CONFLICT']);
  });

  it('logs name and schema annotation hints without failing Preview or renaming an existing collection', async () => {
    const logged = { info: [] as string[], warn: [] as string[] };
    const logger = { ...silent, info: (message: string) => logged.info.push(message), warn: (message: string) => logged.warn.push(message) };
    const mock = mockUns({
      [ENSURE]: ensured(
        {
          alias: 'orders',
          collectionId: 'c-orders',
          ignored: [
            { path: 'name', reason: 'ANNOTATION_NOT_APPLIED', message: 'Collection name is only set at creation' },
            { path: '', reason: 'ANNOTATION_NOT_APPLIED', message: 'Collection description is only set at creation' },
            { path: 'status', reason: 'ANNOTATION_NOT_APPLIED' },
            { path: 'legacy', reason: 'UNDECLARED_PROPERTY' },
          ],
        },
        { alias: 'lines', collectionId: 'c-lines' },
      ),
    });
    const state = await client(mock, { logger }).ensure();
    expect(state.collectionIds.get('orders')).toBe('c-orders');
    expect(logged.warn).toHaveLength(1);
    expect(logged.warn[0]).toMatch(/not applied: orders\.name, orders, orders\.status\. Rename with metadata:updateOne/);
    expect(logged.warn[0]).toMatch(/schema:replace, selecting alias, recordSchema, indexes and description from compileCollection/);
    expect(mock.calls(ENSURE)[0].body).toMatchObject({ collections: [{ alias: 'orders', name: '生产工单' }, { alias: 'lines', name: '工单明细' }] });
    expect(mock.sent).toHaveLength(1);
    expect(logged.info).toHaveLength(1);
    expect(logged.info[0]).toMatch(/legacy UNDECLARED_PROPERTY/);
    expect(logged.info[0]).not.toMatch(/status/);
  });

  it('sends the same annotations for an unchanged declaration, so ensure reports no annotation difference', () => {
    const declare = () =>
      defineCollection({
        alias: 'tickets',
        name: '支持工单',
        description: 'Support tickets',
        schema: z
          .object({
            title: z.string().describe('Short summary'),
            severity: z.enum(['LOW', 'HIGH']).describe('Triage level').optional(),
            steps: z.array(z.object({ note: z.string().describe('步骤说明') })),
          })
          .describe('One ticket'),
      });
    const first = compileCollection(declare());
    expect(compileCollection(declare())).toEqual(first);
    expect(first.description).toBe('Support tickets');
    expect(first.recordSchema.description).toBe('One ticket');
    expect(first.recordSchema.properties?.title.description).toBe('Short summary');
    expect(first.recordSchema.properties?.severity.description).toBe('Triage level');
    expect(first.recordSchema.properties?.steps.items?.properties?.note.description).toBe('步骤说明');
    // No description declared → none sent; ensure only flags a non-empty declared description that differs.
    expect('description' in compileCollection(defineCollection({ alias: 'bare', name: '基础记录', schema: z.object({ a: z.string() }) }))).toBe(false);
  });

  it('throws ensure warnings in preview after seeding, and only logs them when deployed', async () => {
    const reply = ensured(
      { alias: 'orders', collectionId: 'c-orders', status: 'created' },
      { alias: 'lines', collectionId: 'c-lines', warnings: [{ code: 'REQUIRED_NOT_ENFORCED', path: 'sku' }] },
    );
    const seeds = { '/uns/collections/c-orders/records:bulkWrite': ok({ insertedCount: 2 }) };

    const preview = mockUns({ [ENSURE]: reply, ...seeds });
    expect((await failed(client(preview).ensure())).code).toBe('SCHEMA_WARNINGS');
    expect(preview.calls('/uns/collections/c-orders/records:bulkWrite')).toHaveLength(1);

    const warnings: unknown[] = [];
    const deployed = mockUns({ [ENSURE]: reply, ...seeds });
    const state = await client(deployed, { environment: 'deployed', logger: { ...silent, warn: (...args: unknown[]) => warnings.push(args) } }).ensure();
    expect(state.collectionIds.get('lines')).toBe('c-lines');
    expect(warnings).toHaveLength(1);
  });

  it('surfaces APP_GRANT_REVOKED without retrying grants', async () => {
    const mock = mockUns({ [ENSURE]: fail(403, 'APP_GRANT_REVOKED') });
    expect(await failed(client(mock).collection(orders).countDocuments())).toMatchObject({ code: 'APP_GRANT_REVOKED', status: 403 });
  });

  it('accepts 128 declarations without I/O and rejects 129', () => {
    const many = Array.from({ length: 129 }, (_, n) => defineCollection({ alias: `c${n}`, name: `测试集合 ${n}`, schema: z.object({ a: z.string() }) }));
    const mock = mockUns({});
    expect(() => client(mock, { collections: many.slice(0, 128) })).not.toThrow();
    expect(() => client(mock, { collections: many })).toThrow(/at most 128 collections/);
    expect(mock.sent).toHaveLength(0);
  });

  it('surfaces an older server declaration limit without splitting or replaying ensure', async () => {
    const many = Array.from({ length: 72 }, (_, n) => defineCollection({ alias: `c${n}`, name: `测试集合 ${n}`, schema: z.object({ a: z.string() }) }));
    const mock = mockUns({ [ENSURE]: fail(400, 'INVALID_REQUEST') });
    expect(await failed(client(mock, { collections: many }).ensure())).toMatchObject({ code: 'INVALID_REQUEST', status: 400 });
    expect(mock.sent).toHaveLength(1);
    expect(mock.sent[0].body.collections).toHaveLength(72);
  });

  it('rejects undeclared collections', () => {
    const data = client(mockUns({}));
    expect(() => data.collection('ghost')).toThrow(/not declared/);
    const stray = defineCollection({ alias: 'stray', name: '未声明记录', schema: z.object({ a: z.string() }) });
    expect(() => data.collection(stray)).toThrow(/missing from the `collections`/);
  });
});

describe('stale collection recovery', () => {
  const RECREATED = ensured({ alias: 'orders', collectionId: 'c-orders-2', status: 'created' }, { alias: 'lines', collectionId: 'c-lines' });
  const count = (n: number) => ok({ count: n, capped: false });

  it('re-ensures, reseeds and retries once when the App grant went with the collection', async () => {
    const mock = mockUns({
      [ENSURE]: [BOTH_UNCHANGED, RECREATED],
      '/uns/collections/c-orders/records:count': NOT_GRANTED,
      '/uns/collections/c-orders-2/records:bulkWrite': ok({ insertedCount: 2 }),
      '/uns/collections/c-orders-2/records:count': count(2),
    });
    expect(await client(mock).collection(orders).countDocuments()).toEqual({ count: 2, capped: false });
    expect(mock.calls(ENSURE)).toHaveLength(2);
    expect(mock.calls('/uns/collections/c-orders/records:count')).toHaveLength(1);
    expect(mock.calls('/uns/collections/c-orders-2/records:bulkWrite'), 'created again → seeded again').toHaveLength(1);
  });

  it('recovers from COLLECTION_NOT_FOUND (404 or 403), including $lookup targets and transactions', async () => {
    const moved = ensured({ alias: 'orders', collectionId: 'c-orders' }, { alias: 'lines', collectionId: 'c-lines-2' });
    const mock = mockUns({
      [ENSURE]: [BOTH_UNCHANGED, moved],
      '/uns/collections/c-orders/records:aggregate': sent => {
        const lookup = (sent.body.pipeline as { $lookup?: { collectionId: string } }[])[0].$lookup!;
        return lookup.collectionId === 'c-lines' ? GONE : ok({ items: [{ n: 1 }], pageInfo: { hasMore: false } });
      },
    });
    const rows = await client(mock)
      .collection(orders)
      .aggregate([{ $lookup: { from: lines, localField: '_id', foreignField: 'orderId', as: 'lines' } }, { $group: { _id: null, n: { $sum: 1 } } }])
      .toArray();
    expect(rows).toEqual([{ n: 1 }]);
    expect(mock.calls(ENSURE)).toHaveLength(2);

    const tx = mockUns({
      [ENSURE]: [BOTH_UNCHANGED, moved],
      '/uns/records:transact': sent =>
        (sent.body.items as { collectionId: string }[])[0].collectionId === 'c-lines-2'
          ? ok({ status: 'committed', replayed: false, results: [] })
          : // Not granted and gone: UNS answers 403 with COLLECTION_NOT_FOUND.
            fault(403, 'FORBIDDEN', 'App has no permission for this Collection operation', { reason: 'COLLECTION_NOT_FOUND', collectionId: 'c-lines' }),
    });
    await client(tx).transact([{ opId: 'a', action: 'record.create', collection: lines, data: { orderId: 'o-1', sku: 'S' } }]);
    expect(tx.calls('/uns/records:transact').map(sent => (sent.body.items as { collectionId: string }[])[0].collectionId)).toEqual(['c-lines', 'c-lines-2']);
  });

  it('does not retry when the rebuild changes no collection ID, nor without a stale-collection data.reason', async () => {
    const unchanged = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records:count': NOT_GRANTED });
    expect((await failed(client(unchanged).collection(orders).countDocuments())).status).toBe(403);
    expect(unchanged.calls(ENSURE)).toHaveLength(2);
    expect(unchanged.calls('/uns/collections/c-orders/records:count')).toHaveLength(1);

    for (const reply of [
      fault(404, 'NOT_FOUND', 'record filter matched no records'),
      fault(403, 'FORBIDDEN', 'employee cannot access this Record'),
      fault(403, 'APP_GRANT_REVOKED', "an administrator revoked this App's grant for the Collection", { reason: 'GRANT_REVOKED' }),
      NO_UNS_DELETE,
      // The message text alone never triggers a rebuild.
      fault(403, 'FORBIDDEN', 'App has no permission for this Collection operation'),
    ]) {
      const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records:count': reply });
      await failed(client(mock).collection(orders).countDocuments());
      expect(mock.calls(ENSURE), JSON.stringify(reply.body.data)).toHaveLength(1);
    }
  });

  it('surfaces APP_GRANT_REVOKED from the rebuild', async () => {
    const mock = mockUns({
      [ENSURE]: [BOTH_UNCHANGED, fail(403, 'APP_GRANT_REVOKED')],
      '/uns/collections/c-orders/records:count': NOT_GRANTED,
    });
    expect((await failed(client(mock).collection(orders).countDocuments())).code).toBe('APP_GRANT_REVOKED');
  });

  it('shares one rebuild between concurrent failures and rebuilds at most once per interval', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records:count': NOT_GRANTED });
    const handle = client(mock).collection(orders);
    await Promise.allSettled([handle.countDocuments(), handle.countDocuments(), handle.countDocuments()]);
    expect(mock.calls(ENSURE), 'one initial ensure plus one shared rebuild').toHaveLength(2);
    await failed(handle.countDocuments());
    expect(mock.calls(ENSURE), 'inside the interval: no rebuild').toHaveLength(2);
    vi.setSystemTime(1_000_000 + REBUILD_INTERVAL_MS);
    await failed(handle.countDocuments());
    expect(mock.calls(ENSURE)).toHaveLength(3);
  });

  it('rebuilds but does not retry a call that continues an old cursor', async () => {
    const mock = mockUns({
      [ENSURE]: [BOTH_UNCHANGED, RECREATED],
      '/uns/collections/c-orders/records:find': [
        ok({ items: [{ id: 'o-1', collectionId: 'c-orders', data: { code: 'A', status: 'OPEN' }, revision: 1 }], pageInfo: { hasMore: true, nextCursor: 'k1' } }),
        NOT_GRANTED,
      ],
      '/uns/collections/c-orders-2/records:bulkWrite': ok({ insertedCount: 2 }),
    });
    expect((await failed(client(mock).collection(orders).find({}, { limit: 400 }).toArray())).status).toBe(403);
    expect(mock.calls(ENSURE)).toHaveLength(2);
    expect(mock.calls('/uns/collections/c-orders-2/records:find')).toHaveLength(0);
  });

  it('refreshes a stale collection ID without replaying a batched cursor', async () => {
    const path = '/uns/records:queryBatch';
    const mock = mockUns({
      [ENSURE]: [BOTH_UNCHANGED, RECREATED],
      [path]: NOT_GRANTED,
      '/uns/collections/c-orders-2/records:bulkWrite': ok({ insertedCount: 2 }),
    });
    const data = client(mock);
    const handle = data.collection(orders);
    const page = handle.query.findCursorPage({}, { cursor: 'old-collection-token' });
    expect((await failed(data.queryBatch({ page }))).status).toBe(403);
    expect(mock.calls(ENSURE)).toHaveLength(2);
    expect(mock.calls(path)).toHaveLength(1);
  });
});

describe('collection operations', () => {
  const record = (id: string, data: Record<string, unknown>) => ({ id, collectionId: 'c-orders', data, revision: 2, createdAt: 1, updatedAt: 5, sourceId: null, sourceTime: null });

  it('pages find() through nextCursor and flattens records', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:find': [
        ok({ items: [record('o-1', { code: 'A', status: 'OPEN' }), record('o-2', { code: 'B', status: 'OPEN' })], pageInfo: { hasMore: true, nextCursor: 'n1' } }),
        ok({ items: [record('o-3', { code: 'C', status: 'OPEN' })], pageInfo: { hasMore: false, nextCursor: null } }),
      ],
    });
    const docs = await client(mock).collection(orders).find({ status: 'OPEN' }).sort({ code: -1 }).limit(3).toArray();
    expect(docs[0]).toEqual({ code: 'A', status: 'OPEN', _id: 'o-1', _meta: { revision: 2, createdAt: 1, updatedAt: 5 } });
    expect(docs.map(doc => doc._id)).toEqual(['o-1', 'o-2', 'o-3']);
    const [first, second] = mock.calls('/uns/collections/c-orders/records:find');
    expect(first.body).toEqual({ collectionId: 'c-orders', filter: { status: 'OPEN' }, sort: [['code', -1]], limit: 3 });
    expect(second.body).toEqual({ collectionId: 'c-orders', filter: { status: 'OPEN' }, sort: [['code', -1]], limit: 3, cursor: 'n1' });
  });

  it('returns one keyset page and sends the continuation token only when requested', async () => {
    const path = '/uns/collections/c-orders/records:find';
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [path]: [
      ok({ items: [record('o-1', { code: 'A' })], pageInfo: { hasMore: true, nextCursor: 'after-a' } }),
      ok({ items: [record('o-2', { code: 'A' })], pageInfo: { hasMore: false, nextCursor: null } }),
    ] });
    const handle = client(mock).collection(orders);
    const filter = { status: 'OPEN' };
    const options = { sort: { code: 1, _id: 1 }, projection: { code: 1 }, pageSize: 1 } as const;

    const first = await handle.findCursorPage(filter, options);
    expect(first).toEqual({
      items: [{ _id: 'o-1', code: 'A', _meta: { revision: 2, createdAt: 1, updatedAt: 5 } }],
      pageInfo: { hasMore: true, nextCursor: 'after-a' },
    });
    expect(mock.calls(path)).toHaveLength(1);
    const second = await handle.findCursorPage(filter, { ...options, cursor: first.pageInfo.nextCursor });
    expect(second.items.map(item => item._id)).toEqual(['o-2']);
    expect(second.pageInfo).toEqual({ hasMore: false, nextCursor: null });
    expect(mock.calls(path).map(call => call.body)).toEqual([
      { collectionId: 'c-orders', filter, sort: [['code', 1], ['_id', 1]], projection: { code: 1 }, limit: 1 },
      { collectionId: 'c-orders', filter, sort: [['code', 1], ['_id', 1]], projection: { code: 1 }, limit: 1, cursor: 'after-a' },
    ]);
  });

  it('stops at the limit and returns findOne as null when empty', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:find': ok({ items: [], pageInfo: { hasMore: false } }),
    });
    expect(await client(mock).collection(orders).findOne({ _id: 'missing' })).toBeNull();
    expect(mock.calls('/uns/collections/c-orders/records:find')[0].body.limit).toBe(1);
  });

  it('keeps find batchSize independent from the result limit and follows opaque cursors', async () => {
    const path = '/uns/collections/c-orders/records:find';
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [path]: [
      ok({ items: [record('o-1', { code: 'A' }), record('o-2', { code: 'B' })], pageInfo: { hasMore: true, nextCursor: 'after-b' } }),
      ok({ items: [record('o-3', { code: 'C' }), record('o-4', { code: 'D' })], pageInfo: { hasMore: true, nextCursor: 'after-d' } }),
    ] });
    const cursor = client(mock).collection(orders).find({ status: 'OPEN' }).sort({ code: 1 }).project({ code: 1 }).batchSize(2).limit(3);
    expect((await cursor.toArray()).map(row => row._id)).toEqual(['o-1', 'o-2', 'o-3']);
    expect(mock.calls(path).map(call => call.body)).toEqual([
      { collectionId: 'c-orders', filter: { status: 'OPEN' }, sort: [['code', 1]], projection: { code: 1 }, limit: 2 },
      { collectionId: 'c-orders', filter: { status: 'OPEN' }, sort: [['code', 1]], projection: { code: 1 }, limit: 2, cursor: 'after-b' },
    ]);
    expect(() => cursor.batchSize(1)).toThrow('before iteration');
  });

  it('keeps transformed aggregate batchSize fixed when only one result remains', async () => {
    const path = '/uns/collections/c-orders/records:aggregate';
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [path]: [
      ok({ items: [{ code: 'A' }, { code: 'B' }], pageInfo: { hasMore: true, nextPage: 2 } }),
      ok({ items: [{ code: 'C' }, { code: 'D' }], pageInfo: { hasMore: true, nextPage: 3 } }),
    ] });
    const pipeline = [{ $sort: { code: 1 } }, { $skip: 100 }, { $limit: 20 }];
    const rows = await client(mock).collection(orders).aggregate(pipeline).limit(3).batchSize(2).toArray();
    expect(rows).toEqual([{ code: 'A' }, { code: 'B' }, { code: 'C' }]);
    expect(mock.calls(path).map(call => call.body.page)).toEqual([{ mode: 'offset', page: 1, size: 2 }, { mode: 'offset', page: 2, size: 2 }]);
    expect(mock.calls(path).every(call => call.body.pipeline[1].$skip === 100)).toBe(true);
  });

  it('rejects invalid batch sizes locally without initializing collections', () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED });
    const cursor = client(mock).collection(orders).find();
    for (const size of [0, -1, 201, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => cursor.batchSize(size)).toThrow(RangeError);
    }
    expect(cursor.batchSize(1).batchSize(200)).toBe(cursor);
    expect(mock.calls(ENSURE)).toHaveLength(0);
  });

  it.each(['cursor', 'offset'] as const)('accepts aggregate batches above 200 and preserves %s continuation size', async (mode) => {
    const path = '/uns/collections/c-orders/records:aggregate';
    const items = Array.from({ length: 501 }, (_, index) => ({ code: `code-${index}` }));
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [path]: [
      ok({ items: items.slice(0, 500), pageInfo: { hasMore: true, nextCursor: 'after-500', nextPage: 2 } }),
      ok({ items: items.slice(500), pageInfo: { hasMore: false } }),
    ] });
    const pipeline = mode === 'cursor' ? [{ $sort: { code: 1 } }] : [{ $project: { code: 1 } }, { $sort: { code: 1 } }];
    const cursor = client(mock).collection(orders).aggregate(pipeline).batchSize(500).limit(501);
    expect(await cursor.toArray()).toEqual(items);
    expect(mock.calls(path).map(call => call.body.page)).toEqual(mode === 'cursor'
      ? [{ mode, size: 500 }, { mode, size: 500, cursor: 'after-500' }]
      : [{ mode, size: 500, page: 1 }, { mode, size: 500, page: 2 }]);
    expect(() => cursor.batchSize(1000)).toThrow('before iteration');
  });

  it('rejects invalid aggregate batch sizes before initializing collections', () => {
    const mock = mockUns({});
    const cursor = client(mock).collection(orders).aggregate([]);
    for (const size of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => cursor.batchSize(size)).toThrow(RangeError);
    }
    expect(cursor.batchSize(201).batchSize(Number.MAX_SAFE_INTEGER - 1)).toBe(cursor);
    expect(mock.sent).toHaveLength(0);
  });

  it('rejects an unsafe aggregate continuation offset before sending that page', async () => {
    const path = '/uns/collections/c-orders/records:aggregate';
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [path]: ok({
      items: [{ code: 'A' }], pageInfo: { hasMore: true, nextPage: Number.MAX_SAFE_INTEGER },
    }) });
    await expect(client(mock).collection(orders).aggregate([{ $project: { code: 1 } }]).batchSize(2).toArray()).rejects.toThrow('offset must be a safe integer');
    expect(mock.calls(path)).toHaveLength(1);
  });

  it('serves a numbered page and its capped total in one aggregate request', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:aggregate': ok({
        items: [{ _id: 'o-3', code: 'C', status: 'OPEN', _meta: { revision: 1 } }],
        pageInfo: { hasMore: false },
        total: { count: 10000, capped: true },
      }),
    });
    const handle = client(mock).collection(orders);
    const page = await handle.findPage({ status: 'OPEN' }, { sort: { '_meta.createdAt': -1 }, page: 2, pageSize: 20 });
    expect(page).toMatchObject({ total: { count: 10000, capped: true }, page: 2, pageSize: 20 });
    expect(page.items[0]._id).toBe('o-3');
    await handle.findPage({}, { maxCount: 500 });
    const sent = mock.calls('/uns/collections/c-orders/records:aggregate').map(call => call.body);
    expect(sent).toEqual([
      {
        collectionId: 'c-orders',
        pipeline: [{ $match: { status: 'OPEN' } }, { $sort: [['_meta.createdAt', -1]] }],
        page: { mode: 'offset', page: 2, size: 20 },
        count: {},
      },
      { collectionId: 'c-orders', pipeline: [], page: { mode: 'offset', page: 1, size: 20 }, count: { max: 500 } },
    ]);
    expect(mock.calls('/uns/collections/c-orders/records:count')).toHaveLength(0);
  });

  it('counts up to maxCount and reports capped counts', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records:count': ok({ count: 100, capped: true }) });
    expect(await client(mock).collection(orders).countDocuments({ status: 'OPEN' }, { maxCount: 100 })).toEqual({ count: 100, capped: true });
    expect(mock.calls('/uns/collections/c-orders/records:count')[0].body).toEqual({ collectionId: 'c-orders', filter: { status: 'OPEN' }, maxCount: 100 });
  });

  it('keeps ordinary findPage capped at 200', async () => {
    const path = '/uns/collections/c-orders/records:aggregate';
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [path]: ok({ items: [], total: { count: 0, capped: false } }) });
    const result = await client(mock).collection(orders).findPage({}, { pageSize: 1000 });
    expect(result.pageSize).toBe(200);
    expect(mock.calls(path)[0].body.page).toEqual({ mode: 'offset', page: 1, size: 200 });
  });

  it('counts per field value with one $group pipeline', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:aggregate': ok({ items: [{ _id: 'OPEN', count: 5 }, { _id: null, count: 1 }], pageInfo: { hasMore: false } }),
    });
    expect(await client(mock).collection(orders).countBy('status', { qty: { $gt: 0 } })).toEqual([
      { value: 'OPEN', count: 5 },
      { value: null, count: 1 },
    ]);
    expect(mock.calls('/uns/collections/c-orders/records:aggregate')[0].body).toEqual({
      collectionId: 'c-orders',
      pipeline: [{ $match: { qty: { $gt: 0 } } }, { $group: { _id: '$status', count: { $sum: 1 } } }, { $sort: [['count', -1], ['_id', 1]] }],
      page: { mode: 'offset', page: 1, size: 200 },
    });
  });

  it('collects every distinct page', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:aggregate': [ok({ items: [{ _id: 'OPEN' }], pageInfo: { hasMore: true, nextPage: 2 } }), ok({ items: [{ _id: 'DONE' }], pageInfo: { hasMore: false } })],
    });
    expect(await client(mock).collection(orders).distinct('status')).toEqual(['OPEN', 'DONE']);
  });

  it('pages transformed aggregates by offset and converts $sort objects', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:aggregate': [
        ok({ items: [{ _id: 'OPEN', total: 2 }], pageInfo: { mode: 'offset', hasMore: true, nextPage: 2, nextCursor: null } }),
        ok({ items: [{ _id: 'DONE', total: 1 }], pageInfo: { mode: 'offset', hasMore: false, nextPage: null, nextCursor: null } }),
      ],
    });
    const rows = await client(mock).collection(orders).aggregate([{ $group: { _id: '$status', total: { $sum: 1 } } }, { $sort: { total: -1 } }]).toArray();
    expect(rows).toEqual([{ _id: 'OPEN', total: 2 }, { _id: 'DONE', total: 1 }]);
    const [first, second] = mock.calls('/uns/collections/c-orders/records:aggregate');
    expect(first.body.pipeline).toEqual([{ $group: { _id: '$status', total: { $sum: 1 } } }, { $sort: [['total', -1]] }]);
    expect(first.body.page).toEqual({ mode: 'offset', page: 1, size: 200 });
    expect(second.body.page).toEqual({ mode: 'offset', page: 2, size: 200 });
  });

  it('pages $match/$sort-only aggregates by cursor and sends no page for a final $count', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:aggregate': [
        ok({ items: [{ _id: 'o-1' }], pageInfo: { mode: 'cursor', hasMore: true, nextCursor: 'k1', nextPage: null } }),
        ok({ items: [{ _id: 'o-2' }], pageInfo: { mode: 'cursor', hasMore: false, nextCursor: null, nextPage: null } }),
        ok({ items: [{ open: 2 }], pageInfo: { hasMore: false } }),
      ],
    });
    const handle = client(mock).collection(orders);
    const rows = await handle.aggregate([{ $match: { status: 'OPEN' } }, { $sort: { code: 1 } }]).toArray();
    expect(rows.map(row => row._id)).toEqual(['o-1', 'o-2']);
    expect(await handle.aggregate([{ $match: { status: 'OPEN' } }, { $count: 'open' }]).toArray()).toEqual([{ open: 2 }]);
    const [first, second, total] = mock.calls('/uns/collections/c-orders/records:aggregate');
    expect(first.body.page).toEqual({ mode: 'cursor', size: 200 });
    expect(second.body.page).toEqual({ mode: 'cursor', size: 200, cursor: 'k1' });
    expect(total.body.page).toBeUndefined();
  });

  it('resolves $lookup.from to the declared collection ID', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:aggregate': ok({ items: [], pageInfo: { hasMore: false } }),
    });
    const handle = client(mock).collection(orders);
    await handle
      .aggregate([{ $lookup: { from: lines, localField: '_id', foreignField: 'orderId', as: 'lines', pipeline: [{ $sort: { sku: 1 } }] } }])
      .toArray();
    expect(mock.calls('/uns/collections/c-orders/records:aggregate')[0].body.pipeline).toEqual([
      { $lookup: { collectionId: 'c-lines', localField: '_id', foreignField: 'orderId', as: 'lines', pipeline: [{ $sort: [['sku', 1]] }] } },
    ]);
    await expect(handle.aggregate([{ $lookup: { from: 'ghost', localField: 'a', foreignField: 'b', as: 'c' } }]).toArray()).rejects.toThrow(/not declared/);
  });

  it('resolves union branches and nested lookup sources without mutating the pipeline', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:aggregate': ok({ items: [], pageInfo: { hasMore: false } }),
    });
    const handle = client(mock).collection(orders);
    const pipeline = [{ $unionWith: { from: lines, pipeline: [
      { $lookup: { from: orders, localField: 'orderId', foreignField: '_id', as: 'order' } },
      { $sort: { sku: 1 } },
      { $unionWith: { from: 'orders', pipeline: [{ $sort: { code: -1 } }] } },
    ] } }];
    await handle.aggregate(pipeline).toArray();
    expect(mock.calls('/uns/collections/c-orders/records:aggregate')[0].body.pipeline).toEqual([
      { $unionWith: { collectionId: 'c-lines', pipeline: [
        { $lookup: { collectionId: 'c-orders', localField: 'orderId', foreignField: '_id', as: 'order' } },
        { $sort: [['sku', 1]] },
        { $unionWith: { collectionId: 'c-orders', pipeline: [{ $sort: [['code', -1]] }] } },
      ] } },
    ]);
    expect(pipeline[0].$unionWith.from).toBe(lines);
    expect(pipeline[0].$unionWith.pipeline[1]).toEqual({ $sort: { sku: 1 } });
    await expect(handle.aggregate([{ $unionWith: { from: 'ghost' } }]).toArray()).rejects.toThrow(/not declared/);
    expect(mock.calls('/uns/collections/c-orders/records:aggregate')).toHaveLength(1);
  });

  it('validates before writing and sends UNS write bodies', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records': ok({ insertedId: 'o-9', status: 'committed', replayed: false }),
      '/uns/collections/c-orders/records:updateOne': [ok({ matchedCount: 1, modifiedCount: 1, status: 'committed', replayed: false }), ok({ value: record('o-9', { code: 'A', status: 'DONE' }), status: 'committed', replayed: false })],
    });
    const handle = client(mock).collection(orders);
    await expect(handle.insertOne({ code: 'A', status: 'OPEN', colour: 'red' } as never)).rejects.toBeInstanceOf(z.ZodError);
    expect(mock.calls('/uns/collections/c-orders/records')).toHaveLength(0);

    expect(await handle.insertOne({ _id: 'o-9', code: 'A', status: 'OPEN' })).toEqual({ insertedId: 'o-9' });
    expect(mock.calls('/uns/collections/c-orders/records')[0].body).toEqual({
      collectionId: 'c-orders', id: 'o-9', data: { code: 'A', status: 'OPEN' }, idempotencyKey: expect.stringMatching(UUID),
    });

    await handle.updateOne({ _id: 'o-9' }, { $set: { status: 'DONE' }, $inc: { qty: 1 } }, { expectedRevision: 2 });
    expect(mock.calls('/uns/collections/c-orders/records:updateOne')[0].body).toEqual({
      collectionId: 'c-orders',
      filter: { _id: 'o-9' },
      update: { $set: { status: 'DONE' }, $inc: { qty: 1 } },
      expectedRevision: 2,
      idempotencyKey: expect.stringMatching(UUID),
    });

    const moved = await handle.findOneAndUpdate({ _id: 'o-9', status: 'OPEN' }, { $set: { status: 'DONE' } });
    expect(moved?.status).toBe('DONE');
    expect(mock.calls('/uns/collections/c-orders/records:updateOne')[1].body.returnDocument).toBe('after');
  });

  it('returns the insert snapshot in one write without a follow-up read', async () => {
    const snapshot = record('o-created', { code: 'SERVER', status: 'OPEN' });
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records': [
        ok({ insertedId: snapshot.id, value: snapshot, status: 'committed', replayed: false }),
        ok({ insertedId: snapshot.id, value: snapshot, status: 'committed', replayed: true }),
        ok({ insertedId: 'o-plain', status: 'committed', replayed: false }),
      ],
    });
    const handle = client(mock).collection(orders);
    const options = { returnDocument: 'after' as const, idempotencyKey: 'create-order', projection: { code: 1 as const, status: 1 as const } };
    const created = await handle.insertOne({ code: 'INPUT', status: 'OPEN' }, options);
    expect(created).toEqual({ insertedId: snapshot.id, value: { _id: snapshot.id, ...snapshot.data, _meta: {
      revision: snapshot.revision, createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt,
    } } });
    expect(await handle.insertOne({ code: 'INPUT', status: 'OPEN' }, options)).toEqual(created);
    expect(await handle.insertOne({ code: 'PLAIN', status: 'OPEN' }, { returnDocument: 'none' })).toEqual({ insertedId: 'o-plain' });
    const writes = mock.calls('/uns/collections/c-orders/records');
    expect(writes).toHaveLength(3);
    expect(writes[0].body).toEqual({ collectionId: 'c-orders', data: { code: 'INPUT', status: 'OPEN' }, ...options });
    expect(mock.sent.filter(entry => entry.path !== ENSURE)).toEqual(writes);
  });

  it('preserves insert snapshot permission errors without falling back to an ID-only write', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records': NOT_GRANTED });
    const error = await failed(client(mock).collection(orders).insertOne({ code: 'A', status: 'OPEN' }, { returnDocument: 'after' }));
    expect(error).toMatchObject({ code: 'FORBIDDEN', reason: 'COLLECTION_NOT_GRANTED', outcomeUnknown: false });
    expect(mock.calls('/uns/collections/c-orders/records')).toHaveLength(1);
  });

  it('runs updateMany and deleteMany non-atomically through resumeAfter', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:updateMany': [
        ok({ matchedCount: 2, modifiedCount: 2, hasMore: true, resumeAfter: 'r1' }),
        ok({ matchedCount: 1, modifiedCount: 1, hasMore: false }),
        ok({ matchedCount: 1, modifiedCount: 1, hasMore: false, writeErrors: [{ index: 1, code: 'SCHEMA_MISMATCH' }] }),
      ],
      '/uns/collections/c-orders/records:deleteMany': ok({ deletedCount: 4, hasMore: false }),
    });
    const handle = client(mock).collection(orders);
    expect(await handle.updateMany({ status: 'OPEN' }, { $set: { status: 'DONE' } })).toEqual({ matchedCount: 3, modifiedCount: 3 });
    const calls = mock.calls('/uns/collections/c-orders/records:updateMany');
    expect(calls[0].body.atomic).toBe(false);
    expect(calls[1].body.resumeAfter).toBe('r1');
    const partial = await failed(handle.updateMany({ status: 'OPEN' }, { $set: { status: 'DONE' } }));
    expect(partial.code).toBe('WRITE_ERRORS');
    expect(partial.message).toMatch(/already committed: matchedCount=1, modifiedCount=1/);
    expect(await handle.deleteMany({ status: 'DONE' })).toEqual({ deletedCount: 4 });
    expect(mock.calls('/uns/collections/c-orders/records:deleteMany')[0].body.atomic).toBe(false);
  });

  it('reports writes already committed when a later page of updateMany / deleteMany fails, and resumes from there', async () => {
    const UPDATE = '/uns/collections/c-orders/records:updateMany';
    const DELETE = '/uns/collections/c-orders/records:deleteMany';
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      [UPDATE]: [
        ok({ matchedCount: 2, modifiedCount: 2, hasMore: true, resumeAfter: 'r1' }),
        fault(504, 'QUERY_TIMEOUT', 'statement timeout'),
        ok({ matchedCount: 1, modifiedCount: 1, hasMore: false }),
      ],
      [DELETE]: [ok({ deletedCount: 3, hasMore: true, resumeAfter: 'd1' }), failure(503, 'OUTCOME_UNKNOWN', null, 'commit unconfirmed', false, 'unknown')],
    });
    const handle = client(mock).collection(orders);
    const partial = await failed(handle.updateMany({ status: 'OPEN' }, { $inc: { qty: 1 } }));
    expect(partial).toMatchObject({
      code: 'QUERY_TIMEOUT',
      status: 503,
      execution: 'committed',
      outcomeUnknown: false,
      retry: { safe: false },
      details: { matchedCount: 2, modifiedCount: 2, status: 'partiallyCommitted', hasMore: true, resumeAfter: 'r1' },
    });
    expect((partial.cause as DataError).execution).toBe('rolledBack');
    expect(partial.message).toMatch(/resumeAfter/);
    expect(await handle.updateMany({ status: 'OPEN' }, { $inc: { qty: 1 } }, { resumeAfter: 'r1' })).toEqual({ matchedCount: 1, modifiedCount: 1 });
    expect(mock.calls(UPDATE).map(call => call.body.resumeAfter)).toEqual([undefined, 'r1', 'r1']);

    const lost = await failed(handle.deleteMany({ status: 'DONE' }));
    expect(lost).toMatchObject({ code: 'OUTCOME_UNKNOWN', execution: 'unknown', outcomeUnknown: true, details: { deletedCount: 3, resumeAfter: 'd1' } });
  });

  it('adds what UNS reports committed within the failed page, as UNS does for one request', async () => {
    const UPDATE = '/uns/collections/c-orders/records:updateMany';
    const chunkFailed = failure(503, 'TEMPORARILY_UNAVAILABLE', { matchedCount: 50, modifiedCount: 50, status: 'partiallyCommitted', replayed: false, hasMore: true, resumeAfter: 'r150' }, 'chunk failed after partial commit', false, 'committed');
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [UPDATE]: [ok({ matchedCount: 100, modifiedCount: 100, hasMore: true, resumeAfter: 'r100' }), chunkFailed] });
    const partial = await failed(client(mock).collection(orders).updateMany({}, { $inc: { qty: 1 } }));
    expect(partial).toMatchObject({
      code: 'TEMPORARILY_UNAVAILABLE', execution: 'committed', retry: { safe: false },
      details: { matchedCount: 150, modifiedCount: 150, status: 'partiallyCommitted', resumeAfter: 'r150' },
    });
    // The first page itself may commit partly: still committed, with UNS's own counts.
    const first = mockUns({ [ENSURE]: BOTH_UNCHANGED, [UPDATE]: chunkFailed });
    expect(await failed(client(first).collection(orders).updateMany({}, { $inc: { qty: 1 } }))).toMatchObject({
      execution: 'committed', details: { matchedCount: 50, resumeAfter: 'r150' },
    });
  });

  it('surfaces a failure before anything committed unchanged', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/collections/c-orders/records:updateMany': fault(504, 'QUERY_TIMEOUT', 'statement timeout') });
    expect(await failed(client(mock).collection(orders).updateMany({}, { $set: { status: 'DONE' } }))).toMatchObject({ code: 'QUERY_TIMEOUT', execution: 'rolledBack' });
  });

  it('keeps bulk limits and rejects large transactions on a legacy server before sending writes', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/app/context': ok({ appId: 'app-1' }) });
    const data = client(mock);
    const docs = Array.from({ length: 201 }, (_, n) => ({ code: `C-${n}`, status: 'OPEN' as const }));
    const tooLarge = async (promise: Promise<unknown>) => {
      const error = await failed(promise);
      expect(error.code).toBe('BATCH_LIMIT_EXCEEDED');
      expect(error.message).toMatch(/chunks of 200/);
    };
    await tooLarge(data.collection(orders).insertMany(docs));
    await tooLarge(data.collection(orders).bulkWrite(docs.map(document => ({ insertOne: { document } }))));
    expect(await failed(data.transact(docs.map((document, n) => ({ opId: `c${n}`, action: 'record.create' as const, collection: orders, data: document }))))).toMatchObject({ code: 'BATCH_LIMIT_EXCEEDED', execution: 'notStarted' });
    expect(mock.sent.filter(entry => entry.path !== ENSURE && entry.path !== '/uns/app/context')).toHaveLength(0);
  });

  it('maps Mongo bulkWrite operations', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:bulkWrite': ok({ insertedCount: 1, matchedCount: 1, modifiedCount: 1, deletedCount: 1, upsertedCount: 0, insertedIds: { 0: 'o-5' }, upsertedIds: {} }),
    });
    const result = await client(mock).collection(orders).bulkWrite([
      { insertOne: { document: { _id: 'o-5', code: 'E', status: 'OPEN' } } },
      { updateOne: { filter: { _id: 'o-1' }, update: { $set: { status: 'DONE' } } } },
      { deleteOne: { filter: { _id: 'o-2' } } },
    ]);
    expect(result.insertedIds).toEqual({ 0: 'o-5' });
    expect(mock.calls('/uns/collections/c-orders/records:bulkWrite')[0].body.operations).toEqual([
      { insertOne: { id: 'o-5', data: { code: 'E', status: 'OPEN' } } },
      { updateOne: { filter: { _id: 'o-1' }, update: { $set: { status: 'DONE' } } } },
      { deleteOne: { filter: { _id: 'o-2' } } },
    ]);
  });

  it('sends insertMany and bulkWrite atomically: write errors roll the batch back, with no resume position', async () => {
    const writeErrors = [{ index: 1, code: 'DUPLICATE_KEY', message: 'code exists' }];
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/collections/c-orders/records:bulkWrite': ok({ insertedCount: 0, matchedCount: 0, modifiedCount: 0, deletedCount: 0, upsertedCount: 0, status: 'failed', replayed: false, writeErrors }),
    });
    const handle = client(mock).collection(orders);
    const docs = [{ code: 'A', status: 'OPEN' as const }, { code: 'A', status: 'OPEN' as const }];
    for (const promise of [handle.insertMany(docs), handle.bulkWrite(docs.map(document => ({ insertOne: { document } })))]) {
      const error = await failed(promise);
      expect(error).toMatchObject({ code: 'WRITE_ERRORS', execution: 'rolledBack' });
      expect(error.details).toEqual({ writeErrors });
    }
    expect(mock.calls('/uns/collections/c-orders/records:bulkWrite')).toHaveLength(2);
    for (const call of mock.calls('/uns/collections/c-orders/records:bulkWrite')) {
      expect(call.body).toMatchObject({ atomic: true, ordered: true });
      expect(call.body).not.toHaveProperty('resumeAfter');
    }
  });

  it('runs transactions synchronously with resolved collection IDs', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      '/uns/records:transact': [
        ok({ status: 'committed', replayed: false, results: [{ opId: 'create', action: 'record.create', id: 'l-9', status: 'committed', document: record('l-9', { orderId: 'o-1', sku: 'S' }) }] }),
        ok({ status: 'failed', replayed: false, results: [{ opId: 'check', action: 'record.check', id: 'o-1', status: 'failed', error: { code: 'CHECK_FAILED' } }] }),
      ],
    });
    const data = client(mock);
    const result = await data.transact([
      { opId: 'check', action: 'record.check', collection: orders, filter: { _id: 'o-1', status: 'OPEN' } },
      { opId: 'create', action: 'record.create', collection: 'lines', id: 'l-9', data: { orderId: 'o-1', sku: 'S' }, dependsOn: ['check'] },
    ]);
    expect(result.results[0].document?._id).toBe('l-9');
    const body = mock.calls('/uns/records:transact')[0].body;
    expect(body.mode).toBe('sync');
    expect(body.items).toEqual([
      { opId: 'check', action: 'record.check', collectionId: 'c-orders', filter: { _id: 'o-1', status: 'OPEN' } },
      { opId: 'create', action: 'record.create', collectionId: 'c-lines', id: 'l-9', data: { orderId: 'o-1', sku: 'S' }, dependsOn: ['check'] },
    ]);
    const error = await failed(data.transact([{ opId: 'check', action: 'record.check', collection: orders, filter: { _id: 'o-1' } }]));
    expect(error.code).toBe('TRANSACTION_FAILED');
    expect(error.message).toMatch(/CHECK_FAILED/);
  });
});

describe('reads by ID and query batches', () => {
  const doc = (id: string, data: Record<string, unknown>, collectionId = 'c-orders') =>
    ({ id, collectionId, data, revision: 2, createdAt: 1, updatedAt: 5, sourceId: null, sourceTime: null });
  const GET = '/uns/collections/c-orders/records:get';
  const BATCH = '/uns/records:queryBatch';
  const pageInfo = { mode: 'offset', hasMore: false, nextCursor: null, nextPage: null, snapshotScope: 'thisRequestOnly' };

  it('reads all requested IDs in one call, preserving order and missing IDs', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      [GET]: (sent: Sent) => ok({
        items: (sent.body.ids as string[]).filter(id => id !== 'gone').map(id => doc(id, { code: id, status: 'OPEN' })),
        missing: (sent.body.ids as string[]).filter(id => id === 'gone'),
      }),
    });
    const handle = client(mock).collection(orders);
    const found = await handle.get(['o-2', 'gone', 'o-1'], { projection: { code: 1 } });
    expect(found.items.map(item => item._id)).toEqual(['o-2', 'o-1']);
    expect(found.items[0]).toEqual({ code: 'o-2', status: 'OPEN', _id: 'o-2', _meta: { revision: 2, createdAt: 1, updatedAt: 5 } });
    expect(found.missing).toEqual(['gone']);
    expect(mock.calls(GET)[0].body).toEqual({ collectionId: 'c-orders', ids: ['o-2', 'gone', 'o-1'], projection: { code: 1 } });

    const many = Array.from({ length: 1200 }, (_, index) => `o-${index}`);
    expect((await handle.get(many)).items.map(item => item._id)).toEqual(many);
    expect(mock.calls(GET).slice(1).map(call => (call.body.ids as string[]).length)).toEqual([1200]);
  });

  it('sends each ID once, at its first position, in standalone and batch reads', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      [GET]: (sent: Sent) => ok({ items: (sent.body.ids as string[]).map(id => doc(id, { code: id, status: 'OPEN' })), missing: [] }),
      [BATCH]: ok({ results: { line: { ok: true, data: { items: [], missing: ['l-1', 'l-2'] } } } }),
    });
    const data = client(mock);
    const handle = data.collection(orders);
    const ids = ['o-2', 'o-1', 'o-2', ...Array.from({ length: 120 }, (_, index) => `o-${index % 101}`)];
    const found = await handle.get(ids);
    const unique = [...new Set(ids)];
    expect(found.items.map(item => item._id)).toEqual(unique);
    expect(mock.calls(GET).flatMap(call => call.body.ids as string[])).toEqual(unique);
    await data.queryBatch({ line: data.collection(lines).query.get(['l-1', 'l-2', 'l-1']) });
    expect((mock.calls(BATCH)[0].body.queries as { ids: string[] }[])[0].ids).toEqual(['l-1', 'l-2']);
  });

  it('sends a page\'s reads as one request and returns typed results by name', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      [BATCH]: ok({
        results: {
          open: { ok: true, data: { items: [doc('o-1', { code: 'A', status: 'OPEN' })], pageInfo: { ...pageInfo, mode: 'cursor', hasMore: true }, total: { count: 10000, capped: true } } },
          page: { ok: true, data: { items: [{ _id: 'o-3', code: 'C', status: 'OPEN' }], pageInfo, total: { count: 21, capped: false } } },
          done: { ok: true, data: { count: 4, capped: false } },
          byStatus: { ok: true, data: { items: [{ _id: 'OPEN', count: 3 }], pageInfo } },
          codes: { ok: true, data: { values: ['A', 'B'], pageInfo } },
          joined: { ok: true, data: { items: [{ n: 1 }], pageInfo } },
          line: { ok: true, data: { items: [doc('l-1', { orderId: 'o-1', sku: 'S' }, 'c-lines')], missing: ['l-9'] } },
        },
      }),
    });
    const data = client(mock);
    const o = data.collection(orders);
    const result = await data.queryBatch({
      open: o.query.find({ status: 'OPEN' }, { sort: { code: 1 }, limit: 5, maxCount: 10000 }),
      page: o.query.findPage({ status: 'OPEN' }, { page: 2, pageSize: 10 }),
      done: o.query.count({ status: 'DONE' }, { maxCount: 100 }),
      byStatus: o.query.countBy('status'),
      codes: o.query.distinct('code'),
      joined: o.query.aggregate<{ n: number }>([{ $lookup: { from: lines, localField: '_id', foreignField: 'orderId', as: 'lines' } }]),
      line: data.collection(lines).query.get(['l-1', 'l-9']),
    });
    expect(result.open).toMatchObject({ hasMore: true, total: { count: 10000, capped: true } });
    expect(result.open.items[0]._id).toBe('o-1');
    expect(result.page).toMatchObject({ total: { count: 21, capped: false }, page: 2, pageSize: 10 });
    expect(result.done).toEqual({ count: 4, capped: false });
    expect(result.byStatus).toEqual([{ value: 'OPEN', count: 3 }]);
    expect(result.codes).toEqual(['A', 'B']);
    const n: number = result.joined[0].n;
    expect(n).toBe(1);
    expect(result.line).toMatchObject({ items: [{ _id: 'l-1', sku: 'S' }], missing: ['l-9'] });

    expect(mock.calls(BATCH)).toHaveLength(1);
    expect(mock.calls(BATCH)[0].body).toEqual({
      queries: [
        { id: 'open', collectionId: 'c-orders', op: 'find', filter: { status: 'OPEN' }, sort: [['code', 1]], limit: 5, count: { max: 10000 } },
        { id: 'page', collectionId: 'c-orders', op: 'aggregate', pipeline: [{ $match: { status: 'OPEN' } }], page: { mode: 'offset', page: 2, size: 10 }, count: {} },
        { id: 'done', collectionId: 'c-orders', op: 'count', filter: { status: 'DONE' }, maxCount: 100 },
        { id: 'byStatus', collectionId: 'c-orders', op: 'aggregate', pipeline: [{ $group: { _id: '$status', count: { $sum: 1 } } }, { $sort: [['count', -1], ['_id', 1]] }], page: { mode: 'offset', page: 1, size: 200 } },
        { id: 'codes', collectionId: 'c-orders', op: 'distinct', field: 'code', page: { mode: 'offset', page: 1, size: 200 } },
        { id: 'joined', collectionId: 'c-orders', op: 'aggregate', pipeline: [{ $lookup: { collectionId: 'c-lines', localField: '_id', foreignField: 'orderId', as: 'lines' } }], page: { mode: 'offset', page: 1, size: 200 } },
        { id: 'line', collectionId: 'c-lines', op: 'get', ids: ['l-1', 'l-9'] },
      ],
    });
  });

  it('rejects with the first failed item, or settles every item', async () => {
    const refused = { ok: false, error: { code: 'INVALID_REQUEST', reason: 'unknown field', details: [{ path: 'filter.nope' }], execution: 'unknown', retry: { safe: false }, queryId: 'bad' } };
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [BATCH]: ok({ results: { good: { ok: true, data: { count: 1, capped: false } }, bad: refused } }) });
    const data = client(mock);
    const o = data.collection(orders);
    const queries = { good: o.query.count(), bad: o.query.count({ nope: 1 }) };
    const error = await failed(data.queryBatch(queries));
    // A read item is never unknown, whatever it says.
    expect(error).toMatchObject({ code: 'INVALID_REQUEST', status: 400, execution: 'rolledBack', outcomeUnknown: false, details: { queryId: 'bad', details: [{ path: 'filter.nope' }] } });
    expect(error.message).toMatch(/unknown field/);

    const settled = await data.queryBatch(queries, { settle: true });
    expect(settled.good).toEqual({ ok: true, value: { count: 1, capped: false } });
    expect(settled.bad.ok).toBe(false);
    if (!settled.bad.ok) expect(settled.bad.error).toBeInstanceOf(DataError);
  });

  it('sends an opted-in scope and a nested ID marker without expanding the pipeline', async () => {
    const found = { ok: true, data: { items: [doc('o-2', { code: 'B' })], pageInfo } };
    const empty = { ok: true, data: { items: [], pageInfo } };
    const counted = { ok: true, data: { items: [{ n: 1 }], pageInfo } };
    const skipped = { ok: false, error: {
      code: 'CONDITION_FAILED', reason: 'The catalog probe did not prove the absence of matching records',
      path: 'scope', queryId: 'totals', details: [], execution: 'notStarted', retry: { safe: false },
    } };
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      [BATCH]: [
        ok({ results: { live: found, catalog: empty, totals: counted } }),
        ok({ results: { live: found, catalog: empty, totals: skipped } }),
      ],
    });
    const data = client(mock), handle = data.collection(orders);
    const match = { $match: { $and: [{ orderId: { $in: batchRecordIds } }, { sku: 'S' }] } };
    const queries = {
      live: handle.query.find({}, { limit: 200 }),
      catalog: handle.query.find({ _id: { $like: 'snapshot:%' } }, { limit: 1, projection: { _id: 1 } }),
      totals: handle.query.aggregatePage<{ n: number }>([
        { $lookup: { from: lines, localField: '_id', foreignField: 'orderId', as: 'lines', pipeline: [match] } },
        { $group: { _id: null, n: { $sum: 1 } } },
      ]),
    };
    const scope = { idsFrom: 'live', requireEmpty: 'catalog', minIds: 1, maxIds: 200 } as const;
    const result = await data.queryBatch(queries, { scope });
    expect(result.totals.items[0].n).toBe(1);
    expect(mock.calls(BATCH)[0].body).toMatchObject({
      scope,
      queries: [
        { id: 'live', op: 'find', limit: 200 },
        { id: 'catalog', op: 'find', limit: 1, projection: { _id: 1 }, filter: { _id: { $like: 'snapshot:%' } } },
        { id: 'totals', op: 'aggregate', pipeline: [
          { $lookup: { collectionId: 'c-lines', pipeline: [{ $match: { $and: [
            { orderId: { $in: ['$batch.recordIds'] } }, { sku: 'S' },
          ] } }] } },
          { $group: { _id: null, n: { $sum: 1 } } },
        ] },
      ],
    });

    const settled = await data.queryBatch(queries, { scope, settle: true });
    expect(settled.live).toMatchObject({ ok: true, value: { items: [{ _id: 'o-2' }] } });
    expect(settled.totals).toMatchObject({
      ok: false, error: { code: 'CONDITION_FAILED', execution: 'notStarted', cause: { path: 'scope' } },
    });
    expect(mock.calls(BATCH)).toHaveLength(2);
  });

  it('returns an unsupported-scope fault without replaying as an ordinary batch', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      [BATCH]: {
        status: 422,
        body: { code: 422, msg: 'json: unknown field "scope"', requestId: 'req-before-scope', data: null,
          error: { code: 'INVALID_REQUEST', reason: 'Request contains an unknown field or a value of the wrong type',
            path: '/scope', details: [], execution: 'rolledBack', retry: { safe: false } } },
      },
    });
    const data = client(mock), handle = data.collection(orders);
    const queries = {
      live: handle.query.find({}, { limit: 200 }),
      catalog: handle.query.find({ _id: { $like: 'snapshot:%' } }, { limit: 1, projection: { _id: 1 } }),
      totals: handle.query.aggregate([{ $match: { _id: { $in: batchRecordIds } } }]),
    };
    await expect(data.queryBatch(queries, {
      scope: { idsFrom: 'live', requireEmpty: 'catalog', minIds: 1, maxIds: 200 }, settle: true,
    })).rejects.toMatchObject({
      code: 'INVALID_REQUEST', upstreamStatus: 422, execution: 'rolledBack',
      cause: { operation: 'recordQueryBatch', path: '/scope', message: 'json: unknown field "scope"' },
    });
    expect(mock.calls(BATCH)).toHaveLength(1);
  });

  it('includes the opaque cursor in a batched keyset page alongside other reads', async () => {
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      [BATCH]: ok({ results: {
        page: { ok: true, data: { items: [doc('o-2', { code: 'B' })], pageInfo: { ...pageInfo, mode: 'cursor', hasMore: true, nextCursor: 'after-b' } } },
        count: { ok: true, data: { count: 4, capped: false } },
      } }),
    });
    const data = client(mock);
    const handle = data.collection(orders);
    const result = await data.queryBatch({
      page: handle.query.findCursorPage({}, { sort: { code: 1 }, projection: { code: 1 }, pageSize: 1, cursor: 'after-a' }),
      count: handle.query.count(),
    });
    expect(result.page).toMatchObject({ items: [{ _id: 'o-2', code: 'B' }], pageInfo: { hasMore: true, nextCursor: 'after-b' } });
    expect(result.count).toEqual({ count: 4, capped: false });
    expect(mock.calls(BATCH).map(call => call.body)).toEqual([{ queries: [
      { id: 'page', collectionId: 'c-orders', op: 'find', sort: [['code', 1]], projection: { code: 1 }, limit: 1, cursor: 'after-a' },
      { id: 'count', collectionId: 'c-orders', op: 'count' },
    ] }]);
  });

  it('returns aggregate continuation metadata and only reads the explicitly requested page', async () => {
    const rows = Array.from({ length: 201 }, (_, index) => ({ _id: `group-${index}`, count: index + 1 }));
    const mock = mockUns({
      [ENSURE]: BOTH_UNCHANGED,
      [BATCH]: (sent: Sent) => {
        const [query] = sent.body.queries as { page: { page: number; size: number } }[];
        const offset = (query.page.page - 1) * query.page.size;
        return ok({ results: { groups: { ok: true, data: {
          items: rows.slice(offset, offset + query.page.size),
          pageInfo: { ...pageInfo, hasMore: offset + query.page.size < rows.length, nextPage: offset === 0 ? 2 : null },
        } } } });
      },
    });
    const data = client(mock), handle = data.collection(orders);
    const pipeline = [{ $group: { _id: '$code', count: { $sum: 1 } } }, { $sort: { _id: 1 } }];
    const first = await data.queryBatch({ groups: handle.query.aggregatePage<{ _id: string; count: number }>(pipeline) });
    expect(first.groups.items).toEqual(rows.slice(0, 200));
    expect(first.groups.pageInfo).toEqual({ ...pageInfo, hasMore: true, nextPage: 2 });
    expect(mock.calls(BATCH)).toHaveLength(1);
    const second = await data.queryBatch({ groups: handle.query.aggregatePage<{ _id: string; count: number }>(pipeline, { page: first.groups.pageInfo.nextPage!, pageSize: 200 }) });
    const total: number = second.groups.items[0].count;
    expect(total).toBe(201);
    expect(second.groups.pageInfo).toEqual(pageInfo);
    expect(mock.calls(BATCH).map(call => (call.body.queries as { page: unknown }[])[0].page)).toEqual([
      { mode: 'offset', page: 1, size: 200 }, { mode: 'offset', page: 2, size: 200 },
    ]);
  });

  it('uses the existing lookup compiler for a single aggregate page without changing array results', async () => {
    const items = [{ n: 1 }];
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [BATCH]: ok({ results: {
      paged: { ok: true, data: { items, pageInfo } },
      original: { ok: true, data: { items, pageInfo } },
    } }) });
    const data = client(mock), handle = data.collection(orders);
    const pipeline = [{ $lookup: { from: lines, localField: '_id', foreignField: 'orderId', as: 'lines' } }, { $sort: { _id: 1 } }];
    const result = await data.queryBatch({ paged: handle.query.aggregatePage<{ n: number }>(pipeline, { page: 3, pageSize: 10 }), original: handle.query.aggregate<{ n: number }>(pipeline) });
    expect(result.paged).toEqual({ items, pageInfo });
    expect(result.original).toEqual(items);
    const [paged] = mock.calls(BATCH)[0].body.queries as { pipeline: unknown; page: unknown }[];
    expect(paged).toMatchObject({ pipeline: [
      { $lookup: { collectionId: 'c-lines', localField: '_id', foreignField: 'orderId', as: 'lines' } }, { $sort: [['_id', 1]] },
    ], page: { mode: 'offset', page: 3, size: 10 } });
  });

  it('resolves aliases and sort syntax recursively inside a shared-input aggregate page', async () => {
    const items = [{ count: 1 }];
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [BATCH]: ok({ results: {
      counts: { ok: true, data: { items, pageInfo } },
    } }) });
    const data = client(mock), handle = data.collection(orders);
    const sort = { $sort: { sku: 1 } };
    const pipeline = [{ $branch: [
      [{ $project: { _id: 1 } }],
      [{ $branch: [
        [{ $lookup: { from: lines, localField: '_id', foreignField: 'orderId', as: 'lines', pipeline: [sort] } }],
        [{ $unionWith: { from: 'orders' } }],
      ] }],
    ] }];
    const result = await data.queryBatch({ counts: handle.query.aggregatePage<{ count: number }>(pipeline) });
    expect(result.counts).toEqual({ items, pageInfo });
    expect(mock.calls(BATCH)[0].body.queries[0].pipeline).toEqual([{ $branch: [
      [{ $project: { _id: 1 } }],
      [{ $branch: [
        [{ $lookup: { collectionId: 'c-lines', localField: '_id', foreignField: 'orderId', as: 'lines', pipeline: [{ $sort: [['sku', 1]] }] } }],
        [{ $unionWith: { collectionId: 'c-orders' } }],
      ] }],
    ] }]);
    expect(sort).toEqual({ $sort: { sku: 1 } });
  });

  it('reads more than 200 aggregate rows in one explicit batch page', async () => {
    const items = Array.from({ length: 501 }, (_, index) => ({ _id: `group-${index}`, count: index }));
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [BATCH]: ok({ results: {
      groups: { ok: true, data: { items, pageInfo } },
    } }) });
    const data = client(mock), handle = data.collection(orders);
    const result = await data.queryBatch({ groups: handle.query.aggregatePage<{ _id: string; count: number }>([
      { $group: { _id: '$code', count: { $sum: 1 } } }, { $sort: { _id: 1 } },
    ], { page: 2, pageSize: 1000 }) });
    expect(result.groups).toEqual({ items, pageInfo });
    expect(mock.calls(BATCH)).toHaveLength(1);
    expect(mock.calls(BATCH)[0].body.queries[0].page).toEqual({ mode: 'offset', page: 2, size: 1000 });
  });

  it('rejects invalid aggregate page bounds and final count stages without sending requests', () => {
    const mock = mockUns({});
    const query = client(mock).collection(orders).query;
    for (const page of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => query.aggregatePage([], { page })).toThrow(RangeError);
    }
    for (const pageSize of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => query.aggregatePage([], { pageSize })).toThrow(RangeError);
    }
    expect(() => query.aggregatePage([], { page: Number.MAX_SAFE_INTEGER, pageSize: 2 })).toThrow('offset must be a safe integer');
    expect(() => query.aggregatePage([], { page: 1, pageSize: Number.MAX_SAFE_INTEGER - 1 })).not.toThrow();
    expect(() => query.aggregatePage([{ $count: 'total' }])).toThrow('final $count');
    expect(mock.sent).toHaveLength(0);
  });

  it('checks nonempty reads, valid IDs, names and declarations before sending', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED });
    const data = client(mock);
    const count = data.collection(orders).query.count();
    await expect(data.queryBatch({})).rejects.toThrow(/at least one query/);
    await expect(data.queryBatch({ 'bad name': count })).rejects.toThrow(/must match/);
    expect(() => data.collection(orders).query.get([])).toThrow(/nonempty array/);
    expect(await data.collection(orders).get([])).toEqual({ items: [], missing: [] });
    for (const ids of [[''], [1], 'not-an-array']) {
      expect(() => data.collection(orders).query.get(ids as string[])).toThrow(/nonempty array/);
      await expect(data.collection(orders).get(ids as string[])).rejects.toThrow(/nonempty array/);
    }
    const other = client(mock, { collections: [orders] });
    await expect(other.queryBatch({ l: data.collection(lines).query.count() })).rejects.toThrow(/missing from the `collections`/);
    expect(mock.calls(BATCH)).toHaveLength(0);
    expect(mock.calls(GET)).toHaveLength(0);
  });

  it('sends more than 20 queries and 2000 result rows in one batch without an aggregate byte cap', async () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ _id: `o-${i}`, note: 'x'.repeat(2200) }));
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [BATCH]: (sent: Sent) => ok({ results: Object.fromEntries(
      (sent.body.queries as { id: string }[]).map(query => [query.id, { ok: true, data: { items, pageInfo } }]),
    ) }) });
    const data = client(mock), read = data.collection(orders).query.aggregate<{ _id: string; note: string }>([]);
    const result = await data.queryBatch(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`q${i}`, read])));
    expect(Object.values(result).flat()).toHaveLength(4200);
    expect(JSON.stringify(result).length).toBeGreaterThan(8 * 1024 * 1024);
    expect(mock.calls(BATCH)).toHaveLength(1);
    expect((mock.calls(BATCH)[0].body.queries as unknown[]).length).toBe(21);
  });

  it('does not split large ID lookups or in filters inside a batch', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `o-${i}`);
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, [BATCH]: ok({ results: {
      ids: { ok: true, data: { items: [], missing: ids } },
      filtered: { ok: true, data: { items: [], pageInfo } },
    } }) });
    const data = client(mock), handle = data.collection(orders);
    const result = await data.queryBatch({ ids: handle.query.get(ids), filtered: handle.query.find({ _id: { $in: ids } }) });
    expect(result.ids.missing).toEqual(ids);
    expect(mock.calls(BATCH)).toHaveLength(1);
    expect(mock.calls(BATCH)[0].body.queries).toMatchObject([
      { id: 'ids', ids }, { id: 'filtered', filter: { _id: { $in: ids } } },
    ]);
  });
});

describe('transaction step validation', () => {
  const data = () => client(mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/records:transact': ok({ status: 'committed', replayed: false, results: [] }) }));

  it('rejects _id in step data and points to id', async () => {
    const error = await data()
      .transact([{ opId: 'c', action: 'record.create', collection: orders, data: { _id: 'o-1', code: 'A', status: 'OPEN' } }])
      .then(() => undefined, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(z.ZodError);
    expect(String((error as Error).message)).toMatch(/with `id`/);
  });

  it('validates literal fields of a step with bindings and lets bound fields through', async () => {
    const step = (fields: Record<string, unknown>) => [
      { opId: 'read', action: 'record.read' as const, collection: orders, id: 'o-1' },
      {
        opId: 'line',
        action: 'record.create' as const,
        collection: lines,
        data: fields,
        bindings: [{ path: 'data.orderId', ref: 'read', resultPath: 'id' }],
        dependsOn: ['read'],
      },
    ];
    const handle = data();
    await handle.transact(step({ sku: 'S' }));
    await expect(handle.transact(step({ sku: 5 }))).rejects.toBeInstanceOf(z.ZodError);
    await expect(handle.transact(step({ sku: 'S', colour: 'red' }))).rejects.toThrow(/Unknown field/);
    await expect(handle.transact(step({}))).rejects.toBeInstanceOf(z.ZodError);
  });

  it('passes record.query count expectations through', async () => {
    const mock = mockUns({ [ENSURE]: BOTH_UNCHANGED, '/uns/records:transact': ok({ status: 'committed', replayed: false, results: [] }) });
    await client(mock).transact([
      { opId: 'q', action: 'record.query', collection: orders, query: { filter: { code: 'A' }, sort: { code: 1 }, expectCount: { min: 1, max: 1 } } },
    ]);
    expect((mock.calls('/uns/records:transact')[0].body.items as Record<string, unknown>[])[0].query).toEqual({
      filter: { code: 'A' },
      sort: [['code', 1]],
      expectCount: { min: 1, max: 1 },
    });
  });
});

describe('request abort signal', () => {
  const COUNT_PATH = '/uns/collections/c-orders/records:count';
  const routes = () => ({
    [ENSURE]: BOTH_UNCHANGED,
    [COUNT_PATH]: ok({ count: 1, capped: false }),
    '/uns/collections/c-orders/records:bulkWrite': ok({ insertedCount: 0 }),
  });
  const aborted = () => {
    const controller = new AbortController();
    controller.abort();
    return controller.signal;
  };

  it('never sends a call of an aborted request', async () => {
    const mock = mockUns(routes());
    const data = client(mock);
    await data.ensure();
    await expect(runWithAbortSignal(aborted(), () => data.collection(orders).countDocuments())).rejects.toMatchObject({ code: 'DATA_ABORTED', execution: 'notStarted', attempts: 0 });
    expect(mock.calls(COUNT_PATH)).toHaveLength(0);
  });

  it('keeps the signal per request across concurrent async work', async () => {
    const mock = mockUns(routes());
    const data = client(mock);
    await data.ensure();
    const results = await Promise.allSettled([aborted(), new AbortController().signal, aborted()].map((signal, index) =>
      runWithAbortSignal(signal, async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return data.collection(orders).countDocuments({ by: index });
      }),
    ));
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled', 'rejected']);
    expect(mock.calls(COUNT_PATH).map(entry => entry.body.filter)).toEqual([{ by: 1 }]);
  });

  it('does not reach runDetached work, ensure or seeds', async () => {
    const mock = mockUns({ ...routes(), [ENSURE]: ensured({ alias: 'orders', collectionId: 'c-orders', status: 'created' }, { alias: 'lines', collectionId: 'c-lines' }) });
    const data = client(mock);
    await runWithAbortSignal(aborted(), () => runDetached(() => data.collection(orders).countDocuments()));
    expect(mock.calls(ENSURE)).toHaveLength(1);
    expect(mock.calls('/uns/collections/c-orders/records:bulkWrite')).toHaveLength(1);
    expect(mock.calls(COUNT_PATH)).toHaveLength(1);
  });

  it('does not cancel an ensure shared with other requests when the request that started it is aborted', async () => {
    const mock = mockUns(routes());
    const data = client(mock);
    const controller = new AbortController();
    const first = runWithAbortSignal(controller.signal, () => data.collection(orders).countDocuments());
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: 'DATA_ABORTED', execution: 'notStarted', attempts: 0 });
    expect(await data.collection(orders).countDocuments()).toMatchObject({ count: 1 });
    expect(mock.calls(ENSURE)).toHaveLength(1);
  });
});
