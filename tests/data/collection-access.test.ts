import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { REBUILD_INTERVAL_MS } from '../../src/data/bootstrap.js';
import {
  compileCollection,
  createDataClient,
  DataError,
  defineCollection,
  isReadOnlyDefinition,
  type DataClientConfig,
  type SubscriptionEvent,
} from '../../src/data/index.js';

// Draft / published faces: every table is linked read or readwrite; the App key selects the face.
const orders = defineCollection({
  alias: 'orders',
  name: '生产工单',
  directoryPath: ['工厂A'],
  schema: z.object({ code: z.string(), qty: z.number().int().optional() }),
  indexes: [{ path: 'code', unique: true }],
  seed: [{ _id: 'o-1', code: 'A-1' }],
});
const devices = defineCollection({
  alias: 'devices',
  access: 'read',
  name: '设备台账',
  directoryPath: ['工厂A'],
  schema: z.object({ code: z.string(), line: z.string().optional() }),
});

interface Sent {
  path: string;
  body: Record<string, unknown>;
}
type Reply = { status?: number; body: unknown } | ((sent: Sent) => { status?: number; body: unknown });

function mockUns(routes: Record<string, Reply | Reply[]>) {
  const sent: Sent[] = [];
  const queues = new Map(Object.entries(routes).map(([path, reply]) => [path, Array.isArray(reply) ? [...reply] : [reply]]));
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const path = url.slice(url.indexOf('/openapi/v2') + '/openapi/v2'.length).split('?')[0];
    const entry: Sent = { path, body: JSON.parse(String(init?.body ?? '{}')) };
    sent.push(entry);
    const queue = queues.get(path);
    if (!queue) return new Response(JSON.stringify(failure(404, 'NOT_FOUND', null).body), { status: 404 });
    const next = queue.length > 1 ? queue.shift()! : queue[0];
    const reply = typeof next === 'function' ? next(entry) : next;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof globalThis.fetch;
  return { fetch, sent, calls: (path: string) => sent.filter(entry => entry.path === path) };
}

const ok = (data: unknown) => ({ body: { code: 200, msg: 'ok', requestId: 'req-1', data } });
function failure(status: number, code: string, data: Record<string, unknown> | null, msg = code) {
  return {
    status,
    body: { code: status, msg, requestId: 'req-err', data, error: { code, reason: msg, details: [], execution: 'notStarted', retry: { safe: false } } },
  };
}

const ENSURE = '/uns/app/collections/ensure';
const COUNT_ORDERS = '/uns/collections/c-orders/records:count';
const COUNT_DEVICES = '/uns/collections/c-devices/records:count';

function ensured(...results: Record<string, unknown>[]) {
  return ok({
    appId: 'app-1',
    results: results.map(result => ({ revision: 1, status: 'unchanged', ignored: [], warnings: [], indexStatus: [], face: 'draft', ...result })),
  });
}
const ORDERS_OK = { alias: 'orders', collectionId: 'c-orders', logicalId: 'L-orders', access: 'readwrite', permissionLevel: 'readwrite' };
const DEVICES_VERIFIED = { alias: 'devices', collectionId: 'c-devices', logicalId: 'L-devices', access: 'read', permissionLevel: 'read', status: 'verified' };

const silent = { info() {}, warn() {}, error() {} };
function client(mock: ReturnType<typeof mockUns>, overrides: Partial<DataClientConfig> = {}) {
  return createDataClient({
    collections: [orders, devices],
    fetch: mock.fetch,
    apiHost: 'http://gw.local',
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('read declarations', () => {
  it('resolves access, defaults to readwrite and rejects seed / indexes / unknown access at runtime', () => {
    expect(orders.access).toBe('readwrite');
    expect(devices.access).toBe('read');
    expect(devices.indexes).toEqual([]);
    expect(isReadOnlyDefinition(devices)).toBe(true);
    expect(isReadOnlyDefinition(orders)).toBe(false);
    const schema = z.object({ code: z.string() });
    expect(() => defineCollection({ alias: 'r1', name: 'R', schema, access: 'read', seed: [{ _id: 'a', code: 'x' }] } as never)).toThrow(TypeError);
    expect(() => defineCollection({ alias: 'r2', name: 'R', schema, access: 'read', indexes: [{ path: 'code', unique: true }] } as never)).toThrow(TypeError);
    expect(() => defineCollection({ alias: 'r3', name: 'R', schema, access: 'write' } as never)).toThrow(/access must be/);
  });

  it('sends access only for read declarations, never expectedRevision or face', async () => {
    expect(compileCollection(orders)).not.toHaveProperty('access');
    expect(compileCollection(devices)).toMatchObject({ alias: 'devices', access: 'read', indexes: [] });
    const mock = mockUns({ [ENSURE]: ensured(ORDERS_OK, DEVICES_VERIFIED) });
    await client(mock).ensure();
    const body = mock.calls(ENSURE)[0].body as { collections: Record<string, unknown>[] };
    expect(Object.keys(body)).toEqual(['collections']);
    expect(body.collections).toEqual([compileCollection(orders), compileCollection(devices)]);
    for (const item of body.collections) expect(item).not.toHaveProperty('expectedRevision');
  });

  it('refuses writes of a read handle locally (also in transactions) and reads the verified table', async () => {
    const mock = mockUns({ [ENSURE]: ensured(ORDERS_OK, DEVICES_VERIFIED), [COUNT_DEVICES]: ok({ count: 3, capped: false }) });
    const data = client(mock);
    const handle = data.collection(devices);
    for (const attempt of [
      () => handle.insertOne({ code: 'D-1' }),
      () => handle.insertMany([{ code: 'D-1' }]),
      () => handle.updateOne({ code: 'D-1' }, { $set: { line: 'L1' } }),
      () => handle.updateMany({}, { $set: { line: 'L1' } }),
      () => handle.updateManyAtomic({}, { $set: { line: 'L1' } }),
      () => handle.replaceOne({ code: 'D-1' }, { code: 'D-2' }),
      () => handle.deleteOne({ code: 'D-1' }),
      () => handle.deleteMany({}),
      () => handle.findOneAndUpdate({ code: 'D-1' }, { $set: { line: 'L1' } }),
      () => handle.findOneAndReplace({ code: 'D-1' }, { code: 'D-2' }),
      () => handle.findOneAndDelete({ code: 'D-1' }),
      () => handle.bulkWrite([{ deleteOne: { filter: { code: 'D-1' } } }]),
      () => data.transact([{ opId: 'w', action: 'record.create', collection: devices, data: { code: 'D-1' } }]),
      () => data.transact([{ opId: 'w', action: 'record.delete', collection: 'devices', id: 'd-1' }]),
    ]) {
      const error = await failed(attempt());
      expect(error).toMatchObject({ code: 'COLLECTION_READ_ONLY', status: 403, execution: 'notStarted', details: { alias: 'devices' } });
    }
    expect(mock.sent).toHaveLength(0);
    expect(await handle.countDocuments()).toEqual({ count: 3, capped: false });
    expect(mock.calls(ENSURE)).toHaveLength(1);
  });

  it('resolves an alias reference equal to a read declaration to the declaration', async () => {
    const mock = mockUns({ [ENSURE]: ensured(ORDERS_OK, DEVICES_VERIFIED) });
    const data = client(mock);
    expect(data.collection({ alias: 'DEVICES' })).toBe(data.collection(devices));
    expect(await data.resolveCollectionId({ alias: 'devices' })).toBe('c-devices');
    expect(mock.calls('/uns/app/context')).toHaveLength(0);
  });
});

describe('ensure outcomes per runtime', () => {
  const confirmation = {
    requestId: 'scr_0123456789abcdef0123456789abcdef', revision: 12, changeDigest: 'd',
    affectedApps: [{ appId: 'B', appName: '质检', permissionLevel: 'readwrite', inTrash: false }], affectedTopics: [], affectedStreams: [],
  };
  const needsConfirmation = { ...ORDERS_OK, status: 'needsConfirmation', revision: 12, changes: { addedPaths: ['qty'] }, confirmation };

  it('Preview: needsConfirmation blocks only that alias with SCHEMA_CONFIRMATION_REQUIRED', async () => {
    const mock = mockUns({ [ENSURE]: ensured(needsConfirmation, DEVICES_VERIFIED), [COUNT_DEVICES]: ok({ count: 1, capped: false }) });
    const data = client(mock);
    const error = await failed(data.collection(orders).countDocuments());
    expect(error).toMatchObject({
      code: 'SCHEMA_CONFIRMATION_REQUIRED', status: 409, execution: 'notStarted',
      details: { alias: 'orders', requestId: confirmation.requestId, revision: 12, changes: { addedPaths: ['qty'] }, affectedApps: confirmation.affectedApps },
    });
    expect(error.message).toContain('质检');
    expect(mock.calls(COUNT_ORDERS)).toHaveLength(0);
    expect(await data.collection(devices).countDocuments()).toEqual({ count: 1, capped: false });
    // Seeds are written only for created tables.
    expect(mock.calls('/uns/collections/c-orders/records:bulkWrite')).toHaveLength(0);
  });

  it('deployed: needsConfirmation and incompatible log and keep serving the returned IDs', async () => {
    const logged: unknown[][] = [];
    const incompatible = { ...DEVICES_VERIFIED, status: 'incompatible', incompatibility: { missingPaths: ['line'], typeConflicts: [] } };
    const mock = mockUns({
      [ENSURE]: ensured({ ...needsConfirmation, face: 'published' }, { ...incompatible, face: 'published' }),
      [COUNT_ORDERS]: ok({ count: 2, capped: false }), [COUNT_DEVICES]: ok({ count: 5, capped: false }),
    });
    const data = client(mock, { environment: 'deployed', logger: { ...silent, error: (...args: unknown[]) => logged.push(args) } });
    expect(await data.collection(orders).countDocuments()).toEqual({ count: 2, capped: false });
    expect(await data.collection(devices).countDocuments()).toEqual({ count: 5, capped: false });
    expect(logged.map(args => String(args[0])).join('\n')).toMatch(/orders.*质检[\s\S]*devices.*missing line/);
  });

  it('Preview: incompatible blocks the read alias with COLLECTION_SCHEMA_INCOMPATIBLE', async () => {
    const incompatible = {
      ...DEVICES_VERIFIED, status: 'incompatible',
      incompatibility: { missingPaths: ['line'], typeConflicts: [{ path: 'code', expected: 'string', actual: 'integer' }] },
    };
    const mock = mockUns({ [ENSURE]: ensured(ORDERS_OK, incompatible), [COUNT_ORDERS]: ok({ count: 0, capped: false }) });
    const data = client(mock);
    const error = await failed(data.collection(devices).countDocuments());
    expect(error).toMatchObject({
      code: 'COLLECTION_SCHEMA_INCOMPATIBLE', status: 409,
      details: { alias: 'devices', missingPaths: ['line'], typeConflicts: [{ path: 'code', expected: 'string', actual: 'integer' }] },
    });
    expect(await data.collection(orders).countDocuments()).toEqual({ count: 0, capped: false });
  });

  for (const environment of ['preview', 'deployed'] as const) {
    it(`${environment}: unbound fails with COLLECTION_UNBOUND and ensures again at most every 30 s`, async () => {
      let now = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const unbound = { alias: 'devices', collectionId: '', logicalId: '', access: 'read', permissionLevel: null, status: 'unbound', revision: 0 };
      const mock = mockUns({
        [ENSURE]: [ensured(ORDERS_OK, unbound), ensured(ORDERS_OK, unbound), ensured(ORDERS_OK, DEVICES_VERIFIED)],
        [COUNT_DEVICES]: ok({ count: 4, capped: false }), [COUNT_ORDERS]: ok({ count: 0, capped: false }),
      });
      const data = client(mock, { environment });
      const first = await failed(data.collection(devices).countDocuments());
      expect(first).toMatchObject({ code: 'COLLECTION_UNBOUND', status: 503, execution: 'notStarted', details: { alias: 'devices', access: 'read' } });
      await failed(data.collection(devices).countDocuments());
      expect(mock.calls(ENSURE)).toHaveLength(1);
      expect(await data.collection(orders).countDocuments()).toEqual({ count: 0, capped: false });
      now += REBUILD_INTERVAL_MS;
      expect((await failed(data.collection(devices).countDocuments())).code).toBe('COLLECTION_UNBOUND');
      expect(mock.calls(ENSURE)).toHaveLength(2);
      now += REBUILD_INTERVAL_MS;
      expect(await data.collection(devices).countDocuments()).toEqual({ count: 4, capped: false });
      expect(mock.calls(ENSURE)).toHaveLength(3);
      expect(mock.calls(COUNT_DEVICES)).toHaveLength(1);
    });
  }

  it('Preview: a readwrite declaration on a read link only logs GRANT_LEVEL_READ', async () => {
    const warned: unknown[][] = [];
    const readLink = { ...ORDERS_OK, permissionLevel: 'read', status: 'verified', warnings: [{ code: 'GRANT_LEVEL_READ' }] };
    const mock = mockUns({ [ENSURE]: ensured(readLink, DEVICES_VERIFIED) });
    const state = await client(mock, { logger: { ...silent, warn: (...args: unknown[]) => warned.push(args) } }).ensure();
    expect(state.collectionIds.get('orders')).toBe('c-orders');
    expect(warned.map(args => String(args[0])).join('\n')).toContain('linked read-only, declared readwrite: orders');
  });

  it('reads the runtime from TIER0_RUNTIME before NODE_ENV', async () => {
    vi.stubEnv('TIER0_RUNTIME', 'deployed');
    vi.stubEnv('NODE_ENV', 'development');
    const mock = mockUns({ [ENSURE]: ensured(needsConfirmation, DEVICES_VERIFIED), [COUNT_ORDERS]: ok({ count: 9, capped: false }) });
    const data = client(mock, { environment: undefined });
    expect(await data.collection(orders).countDocuments()).toEqual({ count: 9, capped: false });
    vi.stubEnv('TIER0_RUNTIME', 'preview');
    vi.stubEnv('NODE_ENV', 'production');
    const preview = client(mockUns({ [ENSURE]: ensured(needsConfirmation, DEVICES_VERIFIED) }), { environment: undefined });
    expect((await failed(preview.collection(orders).countDocuments())).code).toBe('SCHEMA_CONFIRMATION_REQUIRED');
  });
});

describe('face refusals from UNS', () => {
  for (const [status, code, reason] of [
    [403, 'FORBIDDEN', 'PREVIEW_PUBLISHED_WRITE_DENIED'],
    [403, 'FORBIDDEN', 'PREVIEW_PUBLISHED_READ_DENIED'],
    [422, 'INVALID_REQUEST', 'PREVIEW_READS_PUBLISHED_UNSUPPORTED'],
    [403, 'FORBIDDEN', 'DEPLOYED_DRAFT_ACCESS_DENIED'],
    [409, 'CONDITION_FAILED', 'COLLECTION_NOT_PUBLISHED'],
  ] as const) {
    it(`surfaces data.reason ${reason} as the code, with the UNS code in details.upstreamCode`, async () => {
      const mock = mockUns({
        [ENSURE]: ensured(ORDERS_OK, DEVICES_VERIFIED),
        '/uns/collections/c-orders/records': failure(status, code, { reason, collectionId: 'c-orders', logicalId: 'L-orders' }),
      });
      const error = await failed(client(mock).collection(orders).insertOne({ code: 'A-9' }));
      expect(error).toMatchObject({ code: reason, reason, status, upstreamStatus: status, details: { upstreamCode: code, collectionId: 'c-orders', logicalId: 'L-orders' } });
    });
  }

  it('explains PREVIEW_PUBLISHED_READ_DENIED without retired previewReadsPublished toggle guidance', async () => {
    const mock = mockUns({
      [ENSURE]: ensured(ORDERS_OK, DEVICES_VERIFIED),
      [COUNT_DEVICES]: failure(403, 'FORBIDDEN', { reason: 'PREVIEW_PUBLISHED_READ_DENIED', collectionId: 'c-devices', logicalId: 'L-devices' }),
    });
    const error = await failed(client(mock).collection(devices).countDocuments());
    expect(error).toMatchObject({
      code: 'PREVIEW_PUBLISHED_READ_DENIED',
      reason: 'PREVIEW_PUBLISHED_READ_DENIED',
      status: 403,
      upstreamStatus: 403,
      details: { upstreamCode: 'FORBIDDEN', collectionId: 'c-devices', logicalId: 'L-devices' },
    });
    expect(error.message).toContain('only read and write draft data');
    expect(error.message).toContain('Builder data panel');
    expect(error.message).not.toMatch(/previewReadsPublished|preview reads published data|App settings/i);
  });

  it('explains PREVIEW_READS_PUBLISHED_UNSUPPORTED as retired', async () => {
    const mock = mockUns({
      [ENSURE]: ensured(ORDERS_OK, DEVICES_VERIFIED),
      [COUNT_DEVICES]: failure(422, 'INVALID_REQUEST', { reason: 'PREVIEW_READS_PUBLISHED_UNSUPPORTED', collectionId: 'c-devices' }),
    });
    const error = await failed(client(mock).collection(devices).countDocuments());
    expect(error).toMatchObject({
      code: 'PREVIEW_READS_PUBLISHED_UNSUPPORTED',
      reason: 'PREVIEW_READS_PUBLISHED_UNSUPPORTED',
      status: 422,
      upstreamStatus: 422,
      details: { upstreamCode: 'INVALID_REQUEST', collectionId: 'c-devices' },
    });
    expect(error.message).toContain('previewReadsPublished has been retired');
    expect(error.message).toContain('Builder data panel');
  });

  it('keeps the top-level code for the existing access reasons', async () => {
    const mock = mockUns({
      [ENSURE]: ensured(ORDERS_OK, DEVICES_VERIFIED),
      [COUNT_ORDERS]: failure(403, 'FORBIDDEN', { reason: 'APP_PERMISSION_MISSING', missingPermission: 'uns.read' }),
    });
    const error = await failed(client(mock).collection(orders).countDocuments());
    expect(error).toMatchObject({ code: 'FORBIDDEN', reason: 'APP_PERMISSION_MISSING' });
    expect(error.details).not.toHaveProperty('upstreamCode');
  });
});

describe('subscribe defaults', () => {
  it('includes read declarations and skips an unlinked one with a warning', async () => {
    const readTwo = defineCollection({ alias: 'stations', access: 'read', name: '工位', schema: z.object({ code: z.string() }) });
    const opened: URL[] = [];
    const warned: unknown[][] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith(ENSURE)) {
        return new Response(JSON.stringify(ensured(ORDERS_OK, DEVICES_VERIFIED,
          { alias: 'stations', collectionId: '', logicalId: '', access: 'read', permissionLevel: null, status: 'unbound' }).body));
      }
      opened.push(url);
      const body = { eventId: 'e-1', collectionId: 'c-devices', recordId: 'd-1', revision: 2, change: 'record', occurredAt: 1 };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`id: e-1\nevent: change\ndata: ${JSON.stringify(body)}\n\n`));
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
    }) as typeof globalThis.fetch;
    const data = createDataClient({
      collections: [orders, devices, readTwo], fetch, apiHost: 'http://gw.local', apiKey: 'sk-app', environment: 'preview',
      logger: { ...silent, warn: (...args: unknown[]) => warned.push(args) },
    });
    const events: SubscriptionEvent[] = [];
    for await (const event of data.subscribe()) {
      events.push(event);
      break;
    }
    expect(opened[0].searchParams.getAll('collectionIds')).toEqual(['c-orders', 'c-devices']);
    expect(events[0]).toMatchObject({ type: 'change', collection: 'devices' });
    expect(warned.map(args => String(args[0])).join('\n')).toContain('skipping "stations" (COLLECTION_UNBOUND)');
  });
});
