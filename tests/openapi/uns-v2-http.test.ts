import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUnsV2Client, createClient, UNS_V2_CODEC_SCHEMAS, UNS_V2_CONTRACT_PROVENANCE, UNS_V2_OPERATIONS, UNS_V2_STREAM_OPERATIONS, UnsV2Error, UnsV2OutcomeUnknownError, UnsV2RawNumber } from '../../src/index.js';
import { CloudTransport } from '../../src/cloud-transport.js';
import { HttpClient } from '../../src/openapi/client.js';
import type { UnsV2Request, UnsV2Response } from '../../src/uns-v2/generated.js';

const received: Array<{ method?: string; path?: string; body: string; headers: IncomingMessage['headers'] }> = [];
let respond: (req: IncomingMessage, res: ServerResponse) => void;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  received.push({ method: req.method, path: req.url, body, headers: req.headers });
  respond(req, res);
});
let apiHost = '';
const send = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  apiHost = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

const client = (timeout = 2_000, unsV2MaxResponseBytes?: number) => createClient({
  apiHost, apiKey: 'workspace-bound-key', transportTimeoutMs: timeout, unsV2MaxResponseBytes,
});

const rawClient = (overrides: Parameters<typeof createClient>[0] = {}) => {
  const config = { apiHost, apiKey: 'workspace-bound-key', ...overrides };
  return createUnsV2Client(() => new HttpClient(config), config);
};

describe('UNS v2 localhost HTTP fixture', () => {
  it('previews and deletes only explicit sample identities and preserves their receipt', async () => {
    const start = received.length;
    const samples = [
      { recordId: 'singapore', id: 'extra-1', time: 1794232800000n },
      { recordId: 'singapore', id: 'extra-2', time: 1794232800000n },
    ];
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'preview-samples',
      data: { deletedCount: 1, missingCount: 1, dryRun: true } });
    const preview = await client().uns.sampleDeleteExact({ collectionId: 'weather', samples, dryRun: true });
    expect(preview.data).toEqual({ deletedCount: 1, missingCount: 1, dryRun: true });
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'delete-samples',
      data: { deletedCount: 1, missingCount: 1, dryRun: false } });
    const request = { collectionId: 'weather', samples, idempotencyKey: 'remove-extra-weather' };
    const deleted = await client().uns.sampleDeleteExact(request);
    const replayed = await client().uns.sampleDeleteExact(request);
    expect(deleted.data).toEqual({ deletedCount: 1, missingCount: 1, dryRun: false });
    expect(replayed).toEqual(deleted);
    const calls = received.slice(start);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.method).toBe('POST');
      expect(call.path).toBe('/openapi/v2/uns/collections/weather/samples:deleteExact');
      expect(JSON.parse(call.body).samples).toEqual(samples.map(sample => ({ ...sample, time: Number(sample.time) })));
    }
    expect(JSON.parse(calls[0].body)).toEqual({ collectionId: 'weather', samples: samples.map(sample => ({ ...sample, time: Number(sample.time) })), dryRun: true });
    expect(calls[1].body).toBe(calls[2].body);
    expect(JSON.parse(calls[1].body).idempotencyKey).toBe('remove-extra-weather');
    expect(JSON.parse(calls[1].body)).not.toHaveProperty('dryRun');
  });

  it('does not retry or broaden an exact sample deletion rejected by the server', async () => {
    for (const failure of [
      { status: 403, code: 'FORBIDDEN', execution: 'notStarted', safe: false },
      { status: 503, code: 'OUTCOME_UNKNOWN', execution: 'unknown', safe: true },
    ] as const) {
      const start = received.length;
      respond = (_req, res) => send(res, { code: failure.status, msg: 'delete rejected', requestId: 'sample-failure', data: null,
        error: { code: failure.code, reason: 'delete rejected', details: [], execution: failure.execution, retry: { safe: failure.safe } } }, failure.status);
      await expect(client().uns.sampleDeleteExact({ collectionId: 'weather',
        samples: [{ recordId: 'singapore', id: 'extra-1', time: 1794232800000 }], idempotencyKey: 'remove-extra-weather',
      })).rejects.toMatchObject({ code: failure.code, operation: 'sampleDeleteExact', execution: failure.execution, retry: { safe: failure.safe } });
      expect(received.slice(start)).toHaveLength(1);
      expect(received.at(-1)?.path).toBe('/openapi/v2/uns/collections/weather/samples:deleteExact');
    }
  });

  it('submits a collection purge once and preserves the async receipt', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'purge-request',
      data: { status: 'accepted', jobId: 'purge-job', replayed: false, results: [] } });
    const body = { kind: 'collection' as const, ids: ['old-orders', 'old-events'], idempotencyKey: 'purge-once' };
    const result = await client().uns.metadataPurge(body);
    expect(received.slice(start)).toHaveLength(1);
    expect(received.at(-1)?.path).toBe('/openapi/v2/uns/metadata:purge');
    expect(JSON.parse(received.at(-1)!.body)).toEqual(body);
    expect(result.data.status).toBe('accepted');
    expect(result.data.jobId).toBe('purge-job');
    expect(result.data.results).toEqual([]);
  });

  it('keeps purge dryRun optional and carries the intent key on an explicit retry', async () => {
    const start = received.length;
    const caller = client();
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'purge-preview',
      data: { status: 'validated', replayed: false, results: [] } });
    const preview = await caller.uns.metadataPurge({ kind: 'collection', ids: ['old-orders'], dryRun: true });
    expect(preview.data.status).toBe('validated');
    expect(preview.data.jobId).toBeUndefined();
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'purge-replay',
      data: { status: 'accepted', jobId: 'purge-job', replayed: true, results: [] } });
    const request = { kind: 'collection' as const, ids: ['old-orders'], idempotencyKey: 'same-intent' };
    await caller.uns.metadataPurge(request);
    const replay = await caller.uns.metadataPurge(request);
    expect(received.slice(start)).toHaveLength(3);
    expect(received.slice(-2).map(row => JSON.parse(row.body))).toEqual([request, request]);
    expect(replay.data).toMatchObject({ status: 'accepted', jobId: 'purge-job', replayed: true });
  });

  it('carries the insert snapshot and exact revision in one request', async () => {
    const start = received.length;
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"code":200,"msg":"","requestId":"inserted","data":{"insertedId":"r1","status":"committed","replayed":false,"value":{"id":"r1","collectionId":"orders","data":{"code":"A"},"revision":9007199254740993,"createdAt":1792994000000,"updatedAt":1792994000000,"sourceId":null,"sourceTime":null}}}');
    };
    const result = await client().uns.recordInsertOne({ collectionId: 'orders', data: { code: 'A' }, returnDocument: 'after', projection: { code: 1 }, idempotencyKey: 'create-order' });
    expect(received.slice(start)).toHaveLength(1);
    expect(received.at(-1)?.path).toBe('/openapi/v2/uns/collections/orders/records');
    expect(JSON.parse(received.at(-1)!.body)).toEqual({ collectionId: 'orders', data: { code: 'A' }, returnDocument: 'after', projection: { code: 1 }, idempotencyKey: 'create-order' });
    expect(result.data.insertedId).toBe('r1');
    expect(result.data.value?.data).toEqual({ code: 'A' });
    expect(result.data.value?.revision).toEqual(new UnsV2RawNumber('9007199254740993'));
  });

  it('isolates concurrent clients and snapshots their configuration', async () => {
    const start = received.length;
    const config = { apiHost, apiKey: 'key-A' };
    const first = createClient(config);
    config.apiKey = 'key-B';
    const second = createClient(config);
    const pending: ServerResponse[] = [];
    respond = (_req, res) => {
      pending.push(res);
      // Both requests must be in flight before either response is released.
      if (pending.length === 2) {
        for (const response of pending) send(response, { code: 200, msg: '', requestId: 'isolated', data: {} });
      }
    };
    await Promise.all([
      first.uns.recordFind({ collectionId: 'user-a' }),
      second.uns.recordFind({ collectionId: 'user-b' }),
    ]);
    expect(received.slice(start)).toHaveLength(2);
    for (const row of received.slice(start)) {
      expect(row.headers.authorization).toBeUndefined();
      expect(row.headers['x-api-key']).toBe(row.path?.includes('user-a') ? 'key-A' : 'key-B');
    }
  });

  it.each(['redirect', 'socket', 'malformed', 'timeout'] as const)
  ('redacts %s failures without redirects or retries', async kind => {
    const start = received.length;
    const proof = 'private_body.private_detail';
    respond = (req, res) => {
      if (kind === 'socket') { req.socket.destroy(); return; }
      if (kind === 'redirect') { res.writeHead(307, { Location: '/redirected' }); res.end(proof); return; }
      if (kind === 'timeout') { res.writeHead(200); res.write(proof); return; }
      res.end(proof);
    };
    const error = await createClient({ apiHost, apiKey: 'workspace-bound-key', transportTimeoutMs: 150 })
      .uns.recordInsertOne({ collectionId: 'orders', data: {} }).catch(value => value);
    expect(error).toBeInstanceOf(UnsV2OutcomeUnknownError);
    expect(error).toMatchObject({ execution: 'unknown', retry: { safe: false }, outcomeUnknown: true, code: kind === 'socket' ? 'UNS_V2_TRANSPORT_ERROR' :
      kind === 'timeout' ? 'UNS_V2_TRANSPORT_TIMEOUT' : 'UNS_V2_PROTOCOL_ERROR' });
    const diagnostic = `${String(error)}\n${error.stack}\n${JSON.stringify(error)}`;
    for (const sensitive of [proof, 'private_body', 'private_detail', 'workspace-bound-key']) {
      expect(diagnostic).not.toContain(sensitive);
    }
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(received.slice(start)).toHaveLength(1);
    expect(received[start].headers['x-api-key']).toBe('workspace-bound-key');
  });

  it.each(['uninitialized', 'ready'] as const)('reads %s hosted App context without an App selector or initialization writes', async dataState => {
    const start = received.length;
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'app-context', data: {
      appId: '14bfc189-8516-4709-a4c9-865a0f1dc345', name: 'Hosted App', revision: dataState === 'uninitialized' ? 0 : 1, dataState,
      collections: [], platformPermissions: ['openapi.base', 'stream.messages.publish', 'stream.messages.subscribe'],
    } });
    const out = await client().uns.dataAppContext({});
    expect(out.data.appId).toBe('14bfc189-8516-4709-a4c9-865a0f1dc345');
    expect(out.data.name).toBe('Hosted App');
    expect(out.data.dataState).toBe(dataState);
    expect(out.data.revision).toBe(dataState === 'uninitialized' ? 0 : 1);
    expect(out.data.collections).toEqual([]);
    // Fixed App capabilities (app-key-model/1) include the Stream message pair; the response passes them through as is.
    expect(out.data.platformPermissions).toEqual(['openapi.base', 'stream.messages.publish', 'stream.messages.subscribe']);
    expect(received.length - start).toBe(1);
    expect(received.at(-1)?.path).toBe('/openapi/v2/uns/app/context');
    expect(received.at(-1)?.body).toBe('{}');
  });

  it('keeps disabled App context forbidden without retrying or initializing data', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 403, msg: 'App data policy is disabled by an administrator', requestId: 'disabled-app',
      data: { reason: 'APP_DATA_POLICY_DISABLED' },
      error: { code: 'FORBIDDEN', reason: 'APP_DATA_POLICY_DISABLED', details: [], execution: 'notStarted', retry: { safe: false } },
    }, 403);
    await expect(client().uns.dataAppContext({})).rejects.toMatchObject({
      status: 403, code: 'FORBIDDEN', reason: 'APP_DATA_POLICY_DISABLED', execution: 'notStarted', retry: { safe: false },
    });
    expect(received.slice(start)).toHaveLength(1);
    expect(received.at(-1)?.path).toBe('/openapi/v2/uns/app/context');
  });

  it('sends unified index declarations and reads exact business numbers through the 4.0 find route', async () => {
    const start = received.length;
    respond = (req, res) => {
      if (req.url === '/openapi/v2/uns/collections/devices/records:find') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"code":200,"msg":"ok","requestId":"find-4","data":{"items":[{"id":"device-1","collectionId":"devices","revision":1,"createdAt":1,"updatedAt":2,"sourceId":null,"sourceTime":null,"data":{"serial":9007199254740993}}],"pageInfo":{"hasMore":false,"mode":"cursor","nextCursor":null,"nextPage":null,"snapshotScope":"thisRequestOnly"}}}');
      } else send(res, { code: 200, msg: 'ok', requestId: 'collection-4', data: { status: 'completed' } });
    };
    const api = client().uns;
    const item = {
      name: 'Devices', recordSchema: { type: 'object' as const, properties: { serial: { type: 'integer' as const } } },
      indexes: [{ path: 'serial', kind: 'btree' as const, target: 'records' as const, unique: true }],
    };
    await api.metadataInsertOne({ kind: 'collection', id: 'devices', dryRun: false, idempotencyKey: 'index-intent-4', data: item });
    const response = await api.recordFind({ collectionId: 'devices', filter: {}, limit: 10 });
    expect(received.slice(start).map(row => row.path)).toEqual([
      '/openapi/v2/uns/metadata', '/openapi/v2/uns/collections/devices/records:find',
    ]);
    expect(JSON.parse(received[start].body)).toEqual({ kind: 'collection', id: 'devices', dryRun: false, idempotencyKey: 'index-intent-4', data: item });
    expect(received[start].body).not.toContain('uniqueKeys');
    expect(received[start].body).not.toContain('queryIndexes');
    expect(response.data.items).toEqual([{ id: 'device-1', collectionId: 'devices', revision: 1, createdAt: 1, updatedAt: 2, sourceId: null, sourceTime: null, data: { serial: new UnsV2RawNumber('9007199254740993') } }]);
    expect(response.data.pageInfo).toEqual({ hasMore: false, mode: 'cursor', nextCursor: null, nextPage: null, snapshotScope: 'thisRequestOnly' });
  });

  it('keeps one frozen intent and does not retry a 4.0 upsert after an ambiguous response', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, { code: 503, msg: 'unavailable', requestId: 'update-4' }, 503);
    const request = { collectionId: 'devices', filter: { serial: 'A' }, update: { $set: { enabled: true } }, upsert: true, idempotencyKey: 'upsert-intent-4' };
    await expect(client().uns.recordUpdateOne(request)).rejects.toBeInstanceOf(UnsV2Error);
    expect(received.slice(start)).toHaveLength(1);
    expect(received[start].path).toBe('/openapi/v2/uns/collections/devices/records:updateOne');
    expect(JSON.parse(received[start].body)).toEqual(request);
  });

  it('encodes resource identities once and preserves both Sample append owners', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, { code: 200, msg: 'ok', requestId: 'scoped-4', data: {} });
    const api = client().uns;
    await api.recordFind({ collectionId: '设备 #%2F', limit: 1 });
    const request = { dryRun: false, collectionId: 'equipment', recordId: 'device #1', items: [{ time: 1, data: { temperature: 23 } }] };
    await api.sampleAppend(request);
    expect(received.slice(start).map(row => row.path)).toEqual([
      '/openapi/v2/uns/collections/' + encodeURIComponent('设备 #%2F') + '/records:find',
      '/openapi/v2/uns/collections/equipment/records/device%20%231/samples',
    ]);
    expect(JSON.parse(received[start + 1].body)).toEqual(request);
  });

  it('rejects missing, inherited and route-changing path identities before sending a request', async () => {
    const start = received.length;
    const api = client().uns;
    for (const value of ['', '.', '..', 'a/b', 'a\\b', 'a\n', 101, null]) {
      await expect(api.recordFind({ collectionId: value as string })).rejects.toThrow('path identity');
    }
    await expect(api.recordFind(Object.create({ collectionId: 'inherited' }))).rejects.toThrow('path identity');
    expect(received.length).toBe(start);
  });

  it('routes public Connect observations while retaining admission coverage and nullable metrics', async () => {
    const start = received.length;
    respond = (req, res) => {
      const common = { window: { from: 1, to: 2 }, checkedAt: 2, coverage: 'durable-admissions' };
      const data = req.url?.includes('/sources/')
        ? { ...common, items: [{ id: '101', revision: 3, acceptedCaptures: 0, committedWrites: 0, failedRuns: 0, lastDataAt: null }] }
        : req.url?.includes('/runs/')
          ? { items: [], nextCursor: '', checkedAt: 2 }
          : { ...common, id: '202', revision: 4, stats: { admitted: 0, completed: 0, failed: 0, unknown: 0, pending: 0, durationSamples: 0, successRate: null, averageDurationMs: null } };
      send(res, { code: 200, msg: 'ok', requestId: 'connect-observations', data });
    };
    const api = client();
    const source = await api.source.observations.get({ items: [{ id: '101', expectedRevision: 3 }] });
    expect(source.data.coverage).toBe('durable-admissions');
    expect(source.data.items[0].lastDataAt).toBeNull();
    const stream = await api.stream.observations.get({ id: '202' });
    expect(stream.data.stats.successRate).toBeNull();
    const runs = await api.stream.runs.list({ id: '202', size: 10, cursor: 'opaque-cursor' });
    expect(runs.data.items).toEqual([]);
    expect(received.slice(start).map(row => row.path)).toEqual([
      '/openapi/v2/uns/sources/observations/get', '/openapi/v2/uns/streams/observation/get', '/openapi/v2/uns/streams/runs/list',
    ]);
    expect(JSON.parse(received[start + 2].body)).toEqual({ id: '202', size: 10, cursor: 'opaque-cursor' });
    expect(received.slice(start).every(row => row.headers['x-api-key'] === 'workspace-bound-key' && row.headers.authorization === undefined)).toBe(true);
  });

  it('requests summary observations without requiring diagnostic evidence or changing the default view', async () => {
    const start = received.length;
    const data = { id: '202', revision: 4, window: { from: 1, to: 2 }, checkedAt: 2, coverage: 'durable-admissions',
      stats: { admitted: 0, completed: 0, failed: 0, unknown: 0, pending: 0, durationSamples: 0, successRate: null, averageDurationMs: null } };
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'summary-observations', data });
    const api = client();
    const summary = await api.stream.observations.get({ id: '202', view: 'summary' });
    expect(summary.data.stats).toEqual(data.stats);
    expect(summary.data.diagnostics).toBeUndefined();
    await api.stream.observations.get({ id: '202' });
    expect(received.slice(start).map(row => JSON.parse(row.body))).toEqual([{ id: '202', view: 'summary' }, { id: '202' }]);
    expect(received.slice(start).map(row => row.path)).toEqual(Array(2).fill('/openapi/v2/uns/streams/observation/get'));
  });

  it('preserves per-run failure diagnostics, unknown results and legacy records in a successful runs query', async () => {
    const start = received.length;
    const base = { kind: 'delivery', release: '7', entryId: 'tick', trigger: 'timer',
      createdAt: 1, finishedAt: 2, durationMs: 1 };
    const items = [
      { ...base, id: 'scope', status: 'failed', error: {
        code: 'SOURCE_TARGET_SCOPE_MISMATCH', stage: 'validate_binding',
        message: 'The Source request is outside its credential scope.',
        repair: 'Check the Source binding and requested method/path/query.', sourceRequest: 'notDispatched',
      } },
      { ...base, id: 'unknown', status: 'unknown', error: {
        code: 'RESULT_UNKNOWN', stage: 'unknown', message: 'The execution result is unknown.',
        repair: 'Check the run outcome before deciding whether to retry.',
      } },
      { ...base, id: 'legacy', status: 'failed' },
      { ...base, id: 'http-401', status: 'unknown', error: {
        code: 'SOURCE_HTTP_401', stage: 'source_response', message: 'An HTTP Source request returned HTTP 401 during this run.',
        repair: 'Check the Source credential; inspect prior external effects before retrying.',
      } },
    ];
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'run-diagnostics',
      data: { items, nextCursor: '', checkedAt: 3 } });
    const result = await client().stream.runs.list({ id: '202', size: 10 });
    expect(result.data.items).toEqual(items);
    expect(result.data.items[1]).not.toHaveProperty('error.sourceRequest');
    expect(result.data.items[2]).not.toHaveProperty('error');
    expect(result.data.items[3].status).toBe('unknown');
    expect(result.data.items[3]).not.toHaveProperty('error.sourceRequest');
    expect(received.slice(start)).toHaveLength(1);
  });

  it('never retries isolated sample execution or exposes Core-only credentials and ingress routes', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, { code: 503, msg: 'sample runtime unavailable', requestId: 'sample-unavailable' }, 503);
    const api = client();
    await expect(api.stream.sampleTest({ document: { name: 'sample', model: 'script', script: { code: '', timeoutMs: 1000 } }, entryId: 'sample', input: { value: 1 } })).rejects.toBeInstanceOf(UnsV2Error);
    expect(received.slice(start)).toHaveLength(1);
    expect(received[start].path).toBe('/openapi/v2/uns/streams/sample/test');
    const core = rawClient() as unknown as { call(name: string, request: unknown): Promise<unknown> };
    for (const name of ['graph', 'sourceCredentialCreate', 'sourceIngressGet', 'sourceIngressRotate', 'sourceIngressRevoke']) {
      expect(Object.hasOwn(UNS_V2_OPERATIONS, name)).toBe(false);
      await expect(core.call(name, {})).rejects.toThrow('unknown UNS v2 operation');
    }
    for (const name of ['CloudSourceCredentialCreateReq', 'CloudSourceCredentialCreateResponse', 'CloudSourceIngressGetReq', 'CloudSourceIngressRotateReq', 'CloudSourceIngressRevokeReq']) {
      expect(Object.hasOwn(UNS_V2_CODEC_SCHEMAS, name)).toBe(false);
    }
    expect(UNS_V2_CONTRACT_PROVENANCE.version).toBe('5.0.0');
    expect(UNS_V2_CONTRACT_PROVENANCE.cloudContractRevision.split('+')).toEqual(expect.arrayContaining([
      'cloud-source-impact/2', 'data/3', 'collection-namespace/1', 'http-acquisition/2',
      'app-collection/2', 'metadata/1', 'app-data/3', 'hosted-control/1', 'source-bindings/1',
      'record-notifications/1', 'record-delete-samples/1', 'stream-history/1',
      'record-reads/1', 'app-context/4', 'collection-ttl/1', 'error-model/1', 'record-insert-return/1', 'stream-run-error/1',
      'source-lifecycle/2', 'app-collections/2', 'app-data-rule-retirement/1', 'app-key-model/1',
    ]));
    expect(UNS_V2_CONTRACT_PROVENANCE.revision).toBe('07ef8cd30a5465a98c8e6ee0892d02360aee8761');
    expect(UNS_V2_CONTRACT_PROVENANCE.cloudRevision).toBe(UNS_V2_CONTRACT_PROVENANCE.revision);
    expect(UNS_V2_CONTRACT_PROVENANCE.sourceDerivedContractSHA256).toBe(UNS_V2_CONTRACT_PROVENANCE.hashes.contract);
    expect(UNS_V2_CONTRACT_PROVENANCE.publicOperationCount).toBe(97);
    expect(UNS_V2_CONTRACT_PROVENANCE.manifestOperationCount).toBe(106);
    expect(received.slice(start)).toHaveLength(1);
  });

  it.each(['recordAuditList', 'recordAuditAdminList'])('rejects removed %s before encoding or any network request', async name => {
    const start = received.length;
    const api = rawClient();
    expect(Object.hasOwn(api, name)).toBe(false);
    expect(Object.hasOwn(UNS_V2_OPERATIONS, name)).toBe(false);
    const core = api as unknown as { call(name: string, request: unknown): Promise<unknown> };
    // Circular input proves rejection happens before request encoding as well as fetch.
    const circular: Record<string, unknown> = { collectionId: 'orders', recordId: 'order-1' };
    circular.self = circular;
    for (const request of [{ collectionId: 'orders', recordId: 'order-1' }, circular]) {
      await expect(core.call(name, request)).rejects.toThrow('unknown UNS v2 operation');
    }
    expect(received.slice(start)).toHaveLength(0);
  });

  it('sends a Source patch directly and leaves dependency rejection for explicit review', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 422, msg: 'SOURCE_IMPACT_CONFIRMATION_REQUIRED', requestId: 'source-needs-review',
      error: { code: 'INVALID_REQUEST', details: [],
        execution: 'rolledBack', retry: { safe: false } },
    }, 422);
    await expect(client().source.documents.update({
      id: '101', expectedRevision: 2, patch: { name: 'renamed' },
      dryRun: false, idempotencyKey: 'direct-source-rename',
    })).rejects.toMatchObject({ name: 'UnsV2Error', status: 422,
      requestId: 'source-needs-review', execution: 'rolledBack' });
    expect(received.slice(start)).toHaveLength(1);
    expect(received[start].path).toBe('/openapi/v2/uns/sources/documents/update');
    expect(JSON.parse(received[start].body)).toEqual({
      id: '101', expectedRevision: 2, patch: { name: 'renamed' },
      dryRun: false, idempotencyKey: 'direct-source-rename',
    });
  });

  it('preserves explicit Source impact review and history without automatic confirmation or mutation retries', async () => {
    const start = received.length;
    respond = (req, res) => {
      if (req.url === '/openapi/v2/uns/sources/impact') {
        return send(res, { code: 200, msg: 'ok', requestId: 'impact', data: {
          impactRevision: 'reviewed-token', sourceID: '101', sourceRevision: 2, action: 'delete', complete: 1,
          counts: { draft: 1, activeRelease: 1, historicalRelease: 0 }, restrictedCount: 0, references: [], nextOffset: 0, expiresAt: 2_000_000_000_000,
        } });
      }
      if (req.url === '/openapi/v2/uns/sources/history') {
        return send(res, { code: 200, msg: 'ok', requestId: 'history', data: {
          sourceID: '101', currentRevision: 2, deleted: 2, total: 0, missingRevisionCount: 0, nextBeforeRevision: 0, revisions: [],
        } });
      }
      return send(res, { code: 409, msg: 'SOURCE_IMPACT_CHANGED', requestId: 'conflict' }, 409);
    };
    const api = client();
    const review = await api.source.impact({ id: '101', expectedRevision: 2, action: 'delete', size: 20 });
    expect(review.data.impactRevision).toBe('reviewed-token');
    expect(received.length - start).toBe(1);
    expect(received[start].path).toBe('/openapi/v2/uns/sources/impact');
    const history = await api.source.history({ id: '101', size: 20 });
    expect(history.data.sourceID).toBe('101');
    await expect(api.source.documents.delete({ dryRun: false, id: '101', expectedRevision: 2, confirmedImpactRevision: review.data.impactRevision })).rejects.toBeInstanceOf(UnsV2Error);
    expect(received.length - start).toBe(3);
    expect(JSON.parse(received[start + 2].body).confirmedImpactRevision).toBe('reviewed-token');
    expect(received[start + 2].body).not.toContain('workspace');
    expect(received[start + 2].body).not.toContain('tenant');
  });

  it('rejects inherited, unknown and non-string operation names before encoding or fetch', async () => {
    const start = received.length;
    const core = rawClient() as unknown as { call(name: unknown, request: unknown): Promise<unknown> };
    for (const name of ['constructor', '__proto__', 'toString', 'ordinaryUnknown', 'records', 'samples', 'recordCreate', 'recordDelete', { toString: () => 'records' }]) {
      await expect(core.call(name, {})).rejects.toThrow('unknown UNS v2 operation');
    }
    expect(received.length).toBe(start);
  });

  it('uses only the frozen operation path and preserves omission, null and workspace authentication', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 200, msg: 'ok', requestId: 'req-list', data: { items: [], pageInfo: { hasMore: true, nextCursor: 'opaque-next', snapshotScope: 'thisRequestOnly' } },
    });
    const response = await client().uns.recordFind({ collectionId: 'orders', limit: 20, cursor: 'opaque' });
    const result = response.data;
    expect(result.pageInfo.nextCursor).toBe('opaque-next');
    expect(received.slice(start)).toHaveLength(1);
    expect(received[start]).toMatchObject({
      method: 'POST', path: '/openapi/v2/uns/collections/orders/records:find',
      body: '{"collectionId":"orders","limit":20,"cursor":"opaque"}',
      headers: {
        'x-api-key': 'workspace-bound-key',
        'content-type': 'application/json',
      },
    });
    expect(received[start].headers.authorization).toBeUndefined();
  });

  it('preserves numeric and prototype-shaped business fields over HTTP', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"code":200,"msg":"ok","requestId":"req-business","data":{"items":[{"id":"measurement-1","collectionId":"measurements","revision":1,"createdAt":1,"updatedAt":1,"sourceId":null,"sourceTime":null,"data":{"numeric":"123","unit":"bar","nested":{"numeric":false},"nullable":null,"int64Max":9223372036854775807,"int64Min":-9223372036854775808,"decimal":1.0000000000000001,"exponent":9.007199254740993e15,"__proto__":{"polluted":true},"constructor":"business","prototype":"field"}}],"pageInfo":{"hasMore":false,"nextCursor":null,"snapshotScope":"thisRequestOnly"}}}');
    };
    const response = await client().uns.recordFind({ collectionId: 'measurements', limit: 1 });
    const item = response.data.items[0].data;
    expect(item).toEqual({
      ...JSON.parse('{"numeric":"123","unit":"bar","nested":{"numeric":false},"nullable":null,"__proto__":{"polluted":true},"constructor":"business","prototype":"field"}'),
      int64Max: new UnsV2RawNumber('9223372036854775807'),
      int64Min: new UnsV2RawNumber('-9223372036854775808'),
      decimal: new UnsV2RawNumber('1.0000000000000001'),
      exponent: new UnsV2RawNumber('9.007199254740993e15'),
    });
    expect(item && Object.prototype.hasOwnProperty.call(item, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('preserves explicit null and never adds identity or binding fields', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 200, msg: 'created', requestId: 'req-create',
      data: { status: 'committed', replayed: false, results: [] },
    });
    await client().uns.metadataInsertOne({ kind: 'directory', dryRun: false, data: { name: 'root', parentId: null } });
    expect(JSON.parse(received[start].body)).toEqual({ kind: 'directory', dryRun: false, data: { name: 'root', parentId: null } });
    expect(received[start].body).not.toContain('workspace');
    expect(received[start].body).not.toContain('tenant');
    expect(received[start].body).not.toContain('deployment');
    expect(received.length - start).toBe(1);
  });

  it('uses the generated Cloud Source route and typed pagination envelope', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 200, msg: 'ok', requestId: 'req-sources',
      data: {
        complete: true, hasMore: false, page: 1, size: 20, snapshotScope: 'thisRequestOnly',
        total: 0, truncated: false, list: [],
      },
    });
    const response = await client().source.documents.list({ page: 1, size: 20, archived: false });
    expect(response.data).toMatchObject({ complete: true, total: 0, list: [] });
    expect(received[start]).toMatchObject({
      method: 'POST', path: '/openapi/v2/uns/sources/documents/list', body: '{"page":1,"size":20,"archived":false}',
    });
  });

  it('uses collection-scoped Sample find with record and time bounds', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 200, msg: 'ok', requestId: 'req-samples',
      data: { items: [], pageInfo: { hasMore: false, nextCursor: null } },
    });
    const response = await client().uns.sampleFind({
      collectionId: 'measurements', recordIds: ['machine-1', 'machine-2'],
      from: 1000, to: 2000, page: { mode: 'cursor', size: 20 },
    });
    expect(response.data.pageInfo.hasMore).toBe(false);
    expect(received[start]).toMatchObject({
      path: '/openapi/v2/uns/collections/measurements/samples:find',
      body: '{"collectionId":"measurements","recordIds":["machine-1","machine-2"],"from":1000,"to":2000,"page":{"mode":"cursor","size":20}}',
    });
    expect(received.length - start).toBe(1);
  });

  it('keeps Sample aggregate rows flat when resultFormat is omitted or rows', async () => {
    const start = received.length;
    const pipeline: UnsV2Request<'sampleAggregate'>['pipeline'] = [
      { $group: { _id: '$_meta.recordId', latest: { $last: '$value' } } },
    ];
    const request = { collectionId: 'measurements', from: 0, to: 3_600_000, pipeline };
    const data = {
      items: [{ _id: 'machine-1', latest: 42 }],
      pageInfo: { mode: 'offset', hasMore: false, nextPage: null, nextCursor: null, snapshotScope: 'thisRequestOnly' },
    };
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'sample-aggregate-rows', data });
    const omitted = await client().uns.sampleAggregate(request);
    const explicit = await client().uns.sampleAggregate({ ...request, resultFormat: 'rows' });
    expect(omitted.data).toEqual(data);
    expect(explicit.data).toEqual(data);
    const calls = received.slice(start);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toMatchObject({ method: 'POST', path: '/openapi/v2/uns/collections/measurements/samples:aggregate' });
    }
    expect(JSON.parse(calls[0].body)).toEqual(request);
    expect(JSON.parse(calls[1].body)).toEqual({ ...request, resultFormat: 'rows' });
  });

  it('sends all requested Sample series IDs and preserves ordered empty series and exact bucket numbers', async () => {
    const start = received.length;
    const recordIds = ['empty-machine', 'machine-1', ...Array.from({ length: 20 }, (_, index) => `machine-${index + 2}`)];
    const pipeline: UnsV2Request<'sampleAggregate'>['pipeline'] = [
      { $group: {
        _id: { recordId: '$_meta.recordId', hour: { $dateTrunc: { date: '$_meta.time', unit: 'hour' } } },
        latest: { $last: '$value' },
        population: { $stdDevPop: '$value' },
        sample: { $stdDevSamp: '$value' },
      } },
      { $sort: [['_id.hour', 1]] },
    ];
    const request = {
      collectionId: 'measurements', recordIds, from: 0, to: 3_600_000,
      resultFormat: 'series' as const, pipeline, page: { mode: 'offset' as const, size: 21 },
    };
    const pageInfo = { mode: 'offset', hasMore: true, nextPage: 2, nextCursor: null, snapshotScope: 'thisRequestOnly' };
    const items = recordIds.slice(0, 21).map(recordId => ({
      recordId,
      items: recordId === 'machine-1'
        ? [{ _id: { recordId, hour: 0 }, latest: '9007199254740993', population: 0, sample: null }]
        : [],
    }));
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 200, msg: '', requestId: 'sample-aggregate-series', data: { items, pageInfo } })
        .replace('"9007199254740993"', '9007199254740993'));
    };
    const response = await client().uns.sampleAggregate(request);
    expect(response.data.pageInfo).toEqual(pageInfo);
    expect(response.data.items.map(series => series.recordId)).toEqual(recordIds.slice(0, 21));
    expect(response.data.items[0]).toEqual({ recordId: 'empty-machine', items: [] });
    expect(response.data.items[1]).toEqual({
      recordId: 'machine-1',
      items: [{ _id: { recordId: 'machine-1', hour: 0 }, latest: new UnsV2RawNumber('9007199254740993'), population: 0, sample: null }],
    });
    expect(received.slice(start)).toHaveLength(1);
    expect(received[start]).toMatchObject({ method: 'POST', path: '/openapi/v2/uns/collections/measurements/samples:aggregate' });
    expect(JSON.parse(received[start].body)).toEqual(request);
  });

  it('reads Sample resources consistently from find and latest while keeping business numbers exact', async () => {
    const start = received.length;
    const sampleJSON = '{"id":"sample-1","collectionId":"measurements","recordId":"machine-1","time":1000,"receivedAt":1001,"quality":"good","sourceId":null,"data":{"counter":9007199254740993,"temperature":23.5}}';
    respond = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const data = req.url?.endsWith('samples:latest')
        ? '{"series":[{"recordId":"machine-1","sample":' + sampleJSON + '}]}'
        : '{"items":[' + sampleJSON + '],"pageInfo":{"mode":"cursor","hasMore":false,"nextCursor":null,"nextPage":null,"snapshotScope":"thisRequestOnly"}}';
      res.end('{"code":200,"msg":"ok","requestId":"sample-resources-3","data":' + data + '}');
    };
    const api = client().uns;
    const found = await api.sampleFind({ collectionId: 'measurements', recordIds: ['machine-1'], from: 1000, to: 1002 });
    const latest = await api.sampleLatestValues({ collectionId: 'measurements', recordIds: ['machine-1'] });
    const sample = found.data.items[0];
    expect(sample.id).toBe('sample-1');
    expect(sample.time).toBe(1000);
    expect(sample.data.counter).toEqual(new UnsV2RawNumber('9007199254740993'));
    expect(latest.data.series[0].sample).toEqual(sample);
    expect(Object.hasOwn(sample, '_meta')).toBe(false);
    expect(received.slice(start).map(row => row.path)).toEqual([
      '/openapi/v2/uns/collections/measurements/samples:find',
      '/openapi/v2/uns/collections/measurements/samples:latest',
    ]);
  });

  it('uses the single-record write response without inventing batch counters', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 200, msg: 'ok', requestId: 'insert-one-3',
      data: { insertedId: 'order-1', status: 'committed', replayed: true },
    });
    const response = await client().uns.recordInsertOne({
      collectionId: 'orders', id: 'order-1', data: { total: 10 }, idempotencyKey: 'insert-intent-3',
    });
    expect(response.data).toEqual({ insertedId: 'order-1', status: 'committed', replayed: true });
    expect(Object.hasOwn(response.data, 'insertedCount')).toBe(false);
    expect(received.slice(start)).toHaveLength(1);
    expect(JSON.parse(received[start].body).data).toEqual({ total: 10 });
  });

  it('preserves lease tokens and explicit restore intent on their frozen data/3 routes', async () => {
    const start = received.length;
    respond = (req, res) => send(res, {
      code: 200, msg: 'ok', requestId: 'lease-2',
      data: req.url?.endsWith(':lock')
        ? { locks: [{ id: 'order-1', token: 'opaque-lease', expiresAt: 2000, fence: 1, record: { id: 'order-1', collectionId: 'orders', data: { total: 10 }, revision: 1, createdAt: 1, updatedAt: 1, sourceId: null, sourceTime: null } }] }
        : req.url?.endsWith(':unlock') ? { unlockedCount: 1 }
        : { restoredCount: 1, restoredIds: ['order-1'], status: 'committed', replayed: false },
    });
    const api = client().uns;
    const lease = await api.recordLock({ collectionId: 'orders', ids: ['order-1'], ttlMs: 1000 });
    const token = lease.data.locks[0].token;
    expect(token).toBe('opaque-lease');
    expect(lease.data.locks[0].record.data).toEqual({ total: 10 });
    await api.recordUnlock({ collectionId: 'orders', locks: [{ id: 'order-1', token }] });
    const restored = await api.recordRestore({ collectionId: 'orders', ids: ['order-1'], idempotencyKey: 'restore-intent-1' });
    expect(restored.data.restoredIds).toEqual(['order-1']);
    expect(received.slice(start).map(row => row.path)).toEqual([
      '/openapi/v2/uns/collections/orders/records:lock',
      '/openapi/v2/uns/collections/orders/records:unlock',
      '/openapi/v2/uns/collections/orders/records:restore',
    ]);
    expect(JSON.parse(received[start + 1].body)).toEqual({ collectionId: 'orders', locks: [{ id: 'order-1', token: 'opaque-lease' }] });
    expect(JSON.parse(received[start + 2].body).idempotencyKey).toBe('restore-intent-1');
  });

  it('returns a lease conflict without automatically reacquiring or resending the write', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 409, msg: 'locked', requestId: 'lease-conflict', data: null,
      error: { code: 'LOCK_CONFLICT', details: [], execution: 'rolledBack', retry: { safe: false } },
    }, 409);
    await expect(client().uns.recordInsertOne({
      collectionId: 'orders', id: 'order-1', data: { total: 10 },
      idempotencyKey: 'write-intent', assertLocks: [{ collectionId: 'stock', id: 'part-1', token: 'lease' }],
    })).rejects.toMatchObject({
      name: 'UnsV2Error', status: 409, code: 'LOCK_CONFLICT', requestId: 'lease-conflict', execution: 'rolledBack', retry: { safe: false },
    });
    expect(received.slice(start)).toHaveLength(1);
    expect(received[start].path).toBe('/openapi/v2/uns/collections/orders/records');
    expect(JSON.parse(received[start].body).assertLocks).toEqual([{ collectionId: 'stock', id: 'part-1', token: 'lease' }]);
  });

  it('does not expose retired Source state through either facade or raw dispatch', async () => {
    const start = received.length;
    expect(client().source).not.toHaveProperty('state');
    const core = rawClient() as unknown as { call(name: unknown, request: unknown): Promise<unknown> };
    await expect(core.call('sourceStateUpdate', {})).rejects.toThrow('unknown UNS v2 operation');
    expect(received.length).toBe(start);
  });

  it('preserves Resource4 references in Stream document validation', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 200, msg: 'valid', requestId: 'req-document-validate', data: { valid: true, issues: [] },
    });
    await client().stream.documents.validate({ document: {
      name: 'collector', model: 'collection',
      script: { code: 'module.exports = api => api;', timeoutMs: 1_000 },
      sources: [{ alias: 'plant', sourceId: 'source-1', configRevision: 2, resources: ['line/1', 'line/2'] }],
    } });
    expect(JSON.parse(received[start].body)).toMatchObject({
      document: { sources: [{ alias: 'plant', sourceId: 'source-1', configRevision: 2, resources: ['line/1', 'line/2'] }] },
    });
    expect(received[start].path).toBe('/openapi/v2/uns/streams/documents/validate');
  });

  it('uses write receipts for create, deploy and release-specific observation without document reads', async () => {
    const start = received.length;
    const view = { id: '301', name: 'receipts', model: 'program', revision: 3, activeVersion: '0',
      status: 'draft', executionState: 'draft', createdAt: 1, updatedAt: 2 };
    respond = (req, res) => {
      if (req.url?.endsWith('/create')) send(res, { code: 200, msg: '', requestId: 'created', data: view });
      else if (req.url?.endsWith('/deploy')) send(res, { code: 200, msg: '', requestId: 'deployed', data: {
        ...view, activeVersion: '991', activeRelease: 7, status: 'active', executionState: 'active',
      } });
      else if (req.url?.endsWith('/runs/list')) send(res, { code: 200, msg: '', requestId: 'runs', data: {
        items: [{ id: 'other', kind: 'delivery', release: '8', entryId: 'tick', trigger: 'timer', status: 'completed', createdAt: 4 },
          { id: 'this', kind: 'delivery', release: '7', entryId: 'tick', trigger: 'timer', status: 'completed', createdAt: 3 }],
        nextCursor: '', checkedAt: 5,
      } });
      else send(res, { error: 'unexpected read' }, 500);
    };
    const api = client();
    const created = await api.stream.documents.create({ dryRun: false, idempotencyKey: 'create-receipt',
      program: { name: 'receipts', script: { code: 'module.exports=api=>{};', timeoutMs: 5000 } } });
    if (!('id' in created.data)) throw new Error('Expected committed create receipt');
    expect(created.data).not.toHaveProperty('activeRelease');
    const deployed = await api.stream.programs.deploy({ id: created.data.id, expectedRevision: created.data.revision,
      expectedActiveVersion: created.data.activeVersion, dryRun: false, idempotencyKey: 'deploy-receipt' });
    if (!('id' in deployed.data)) throw new Error('Expected committed deployment receipt');
    const runs = await api.stream.runs.list({ id: deployed.data.id, size: 10 });
    expect(runs.data.items.filter(run => String(run.release) === String(deployed.data.activeRelease)).map(run => run.id)).toEqual(['this']);
    expect(received.slice(start).map(row => row.path)).toEqual([
      '/openapi/v2/uns/streams/documents/create', '/openapi/v2/uns/streams/program/deploy', '/openapi/v2/uns/streams/runs/list',
    ]);
    expect(JSON.parse(received[start + 1].body).expectedRevision).toBe(3);
    expect(JSON.parse(received[start + 1].body).expectedActiveVersion).toBe('0');
  });

  it('preserves inactive program receipts without an active release number', async () => {
    const inactive = { id: '301', name: 'stopped', model: 'program', revision: 3, activeVersion: '0',
      status: 'disabled', executionState: 'disabled', createdAt: 1, updatedAt: 2 };
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'inactive', data: inactive });
    const api = client();
    const stopped = await api.stream.documents.disable({ id: '301', expectedRevision: 3, expectedActiveVersion: '991',
      dryRun: false, idempotencyKey: 'disable-receipt' });
    const current = await api.stream.documents.get({ id: '301', view: 'summary' });
    expect(stopped.data).toEqual(inactive);
    expect(current.data).toEqual(inactive);
    expect(stopped.data).not.toHaveProperty('activeRelease');
    expect(current.data).not.toHaveProperty('activeRelease');
  });

  it('keeps deployment previews and historical receipts without a release number intact', async () => {
    const start = received.length;
    const preview = { validated: true, sideEffects: false };
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'preview', data: preview });
    expect((await client().stream.programs.deploy({ id: '301', dryRun: true })).data).toEqual(preview);
    const legacy = { id: '301', name: 'old', model: 'program', revision: 1, activeVersion: '991',
      status: 'active', executionState: 'active', createdAt: 1, updatedAt: 1 };
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'replayed', data: legacy });
    const replay = await client().stream.programs.deploy({ id: '301', dryRun: false, idempotencyKey: 'historical-request' });
    expect(replay.data).toEqual(legacy);
    expect(replay.data).not.toHaveProperty('activeRelease');
    expect(received.slice(start)).toHaveLength(2);
  });

  it('decodes Stream revision and release integers exactly in typed mutation receipts', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"code":200,"msg":"","requestId":"large","data":{"id":"301","name":"large","model":"program","revision":9007199254740993,"activeRelease":9007199254740995,"activeVersion":"991","status":"active","executionState":"active","createdAt":1,"updatedAt":1}}');
    };
    const result = await client().stream.programs.deploy({ id: '301', dryRun: false, idempotencyKey: 'large-receipt' });
    expect(result.data).toMatchObject({ revision: new UnsV2RawNumber('9007199254740993'), activeRelease: new UnsV2RawNumber('9007199254740995') });
  });

  it('treats an ambiguous Stream deployment response as outcome unknown without retrying', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 500, msg: 'not canonical', requestId: 'req-deploy', data: null,
    });
    await expect(client().stream.programs.deploy({
      id: 'stream-1', dryRun: false, expectedRevision: 3, expectedSourceRevision: 7, idempotencyKey: 'deploy-1',
    })).rejects.toMatchObject({
      name: 'UnsV2OutcomeUnknownError', status: 200, operation: 'streamProgramDeploy',
      code: 'UNS_V2_PROTOCOL_ERROR', outcomeUnknown: true,
    });
    expect(received.length - start).toBe(1);
  });

  it('raises a server-reported unknown outcome as UnsV2OutcomeUnknownError with its retry advice, without retrying', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, {
      code: 503, msg: 'commit unconfirmed', requestId: 'req-unknown', data: null,
      error: { code: 'OUTCOME_UNKNOWN', details: [], execution: 'unknown', retry: { safe: true, afterMs: 1000 }, repair: 'replay with the same key' },
    }, 503);
    const error = await client().uns.metadataTransact({
      idempotencyKey: 'intent-1', operations: [{ opId: 'root', action: 'insertOne', kind: 'directory', id: 'root', data: { name: 'Root' } }],
    }).catch(value => value);
    expect(error).toBeInstanceOf(UnsV2OutcomeUnknownError);
    expect(error).toMatchObject({
      status: 503, operation: 'metadataTransact', code: 'OUTCOME_UNKNOWN', requestId: 'req-unknown',
      execution: 'unknown', retry: { safe: true, afterMs: 1000 }, repair: 'replay with the same key', outcomeUnknown: true,
    });
    expect(received.length - start).toBe(1);
  });

  it('keeps a rolled-back write a plain UnsV2Error', async () => {
    respond = (_req, res) => send(res, {
      code: 429, msg: 'overloaded', requestId: 'req-busy', data: null,
      error: { code: 'OVERLOADED', details: [], execution: 'notStarted', retry: { safe: true, afterMs: 1500 } },
    }, 429);
    const error = await client().uns.recordInsertOne({ collectionId: 'orders', data: {} }).catch(value => value);
    expect(error).toBeInstanceOf(UnsV2Error);
    expect(error).not.toBeInstanceOf(UnsV2OutcomeUnknownError);
    expect(error).toMatchObject({ status: 429, code: 'OVERLOADED', execution: 'notStarted', retry: { safe: true, afterMs: 1500 }, outcomeUnknown: false });
  });

  it.each([
    ['the removed retryable/retryAdvice model', { code: 'FORBIDDEN', retryable: false, details: [], retryAdvice: { recommendedAction: 'doNotRetry', canRetrySameRequest: false, keepIdempotencyKey: false } }],
    ['an unknown execution', { code: 'FORBIDDEN', details: [], execution: 'partial', retry: { safe: false } }],
    ['a retry without safe', { code: 'FORBIDDEN', details: [], execution: 'notStarted', retry: {} }],
  ])('rejects an error body with %s as a protocol error', async (_name, body) => {
    respond = (_req, res) => send(res, { code: 403, msg: 'old', requestId: 'req-old', data: null, error: body }, 403);
    await expect(client().uns.recordFind({ collectionId: 'orders' })).rejects.toMatchObject({
      name: 'UnsV2Error', status: 403, code: 'UNS_V2_PROTOCOL_ERROR', execution: 'rolledBack', retry: { safe: false },
    });
  });

  it.each([502, 503, 504])('marks an unenveloped %s safe to resend for a read only', async status => {
    respond = (_req, res) => { res.writeHead(status); res.end('<html>bad gateway</html>'); };
    await expect(client().uns.recordFind({ collectionId: 'orders' })).rejects.toMatchObject({
      name: 'UnsV2Error', status, code: 'UNS_V2_PROTOCOL_ERROR', execution: 'rolledBack', retry: { safe: true },
    });
    await expect(client().uns.recordInsertOne({ collectionId: 'orders', data: {} })).rejects.toMatchObject({
      name: 'UnsV2OutcomeUnknownError', status, code: 'UNS_V2_PROTOCOL_ERROR', execution: 'unknown', retry: { safe: false },
    });
  });

  it('never reports an unknown outcome for a read', async () => {
    respond = (_req, res) => send(res, { code: 503, msg: 'odd', requestId: 'req-read', data: null,
      error: { code: 'TEMPORARILY_UNAVAILABLE', details: [], execution: 'unknown', retry: { safe: true } } }, 503);
    const error = await client().uns.recordFind({ collectionId: 'orders' }).catch(value => value);
    expect(error).not.toBeInstanceOf(UnsV2OutcomeUnknownError);
    expect(error).toMatchObject({ execution: 'rolledBack', outcomeUnknown: false });
  });

  it.each([401, 413])('treats an unenveloped %s from an intermediary as not started, even for a write', async status => {
    respond = (_req, res) => { res.writeHead(status, { 'Content-Type': 'text/html' }); res.end('<html>edge</html>'); };
    const error = await client().uns.recordInsertOne({ collectionId: 'orders', data: {} }).catch(value => value);
    expect(error).not.toBeInstanceOf(UnsV2OutcomeUnknownError);
    expect(error).toMatchObject({ status, code: 'UNS_V2_PROTOCOL_ERROR', execution: 'notStarted', retry: { safe: false } });
  });

  it('keeps an unenveloped 408 unknown for a write', async () => {
    respond = (_req, res) => { res.writeHead(408); res.end('timeout'); };
    await expect(client().uns.recordInsertOne({ collectionId: 'orders', data: {} })).rejects.toMatchObject({ name: 'UnsV2OutcomeUnknownError', execution: 'unknown' });
  });

  it('reads Retry-After of an unenveloped 503 for a read', async () => {
    respond = (_req, res) => { res.writeHead(503, { 'Retry-After': '2' }); res.end('busy'); };
    await expect(client().uns.recordFind({ collectionId: 'orders' })).rejects.toMatchObject({ retry: { safe: true, afterMs: 2000 } });
  });

  it('requires canonical HTTP 200 and envelope code 200 for success', async () => {
    for (const testCase of [
      { status: 200, code: 403 },
      { status: 201, code: 200 },
      { status: 500, code: 200 },
    ]) {
      respond = (_req, res) => send(res, {
        code: testCase.code, msg: 'not canonical', requestId: 'req-mismatch', data: { results: [] },
      }, testCase.status);
      await expect(client().uns.recordFind({ collectionId: 'orders' })).rejects.toMatchObject({
        name: 'UnsV2Error', status: testCase.status, code: 'UNS_V2_PROTOCOL_ERROR', execution: 'rolledBack',
      });
    }
  });

  it('requires a non-success envelope code to match its HTTP status', async () => {
    respond = (_req, res) => send(res, {
      code: 403, msg: 'mismatched', requestId: 'req-mismatch', data: null,
      error: { code: 'FORBIDDEN', details: [], execution: 'notStarted', retry: { safe: false } },
    }, 500);
    await expect(client().uns.recordFind({ collectionId: 'orders' })).rejects.toMatchObject({
      name: 'UnsV2Error', status: 500, code: 'UNS_V2_PROTOCOL_ERROR', retry: { safe: false },
    });
  });

  it('treats a non-canonical mutation success envelope as outcome unknown', async () => {
    respond = (_req, res) => send(res, {
      code: 500, msg: 'not canonical', requestId: 'req-mutation-mismatch', data: null,
    });
    await expect(client().uns.recordDeleteOne({
      dryRun: false, collectionId: 'orders', filter: { _id: 'order-1' },
    })).rejects.toMatchObject({
      name: 'UnsV2OutcomeUnknownError', status: 200, code: 'UNS_V2_PROTOCOL_ERROR', outcomeUnknown: true,
    });
  });

  it('rejects a request above the 16 MiB contract limit before fetch', async () => {
    const start = received.length;
    await expect(client().uns.recordInsertOne({
      dryRun: false,
      collectionId: 'orders',
      data: { payload: 'x'.repeat((16 << 20) + 1) },
    })).rejects.toThrow('UNS v2 request body exceeds the 16777216-byte contract limit');
    expect(received.length).toBe(start);
  });

  it('sends a transaction above 16 MiB in one HTTP request and rejects above 32 MiB locally', async () => {
    const start = received.length;
    respond = (_req, res) => send(res, { code: 200, msg: '', requestId: 'large-transaction', data: { status: 'committed', results: [] } });
    const request = { mode: 'sync' as const, idempotencyKey: 'capacity', items: [{
      opId: 'create', action: 'record.create', collectionId: 'records', id: 'one', data: { payload: 'x'.repeat(17 << 20) },
    }] };
    const result = await client(10_000).uns.recordTransactionExecute(request);
    expect(result.data.status).toBe('committed');
    expect(received.length).toBe(start + 1);
    expect(received.at(-1)?.path).toBe('/openapi/v2/uns/records:transact');
    expect(Buffer.byteLength(received.at(-1)!.body)).toBeGreaterThan(16 << 20);
    request.items[0].data.payload = 'x'.repeat(32 << 20);
    await expect(client().uns.recordTransactionExecute(request)).rejects.toThrow('33554432-byte contract limit');
    expect(received.length).toBe(start + 1);
  });

  it('bounds one large response chunk by bytes without trusting framing metadata', async () => {
    let closed = false;
    respond = (_req, res) => {
      res.once('close', () => { closed = true; });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
      res.end('x'.repeat(513));
    };
    await expect(client(2_000, 512).uns.recordFind({ collectionId: 'orders' })).rejects.toMatchObject({
      name: 'UnsV2Error', status: 200, code: 'UNS_V2_PROTOCOL_ERROR', retry: { safe: false },
    });
    await expect.poll(() => closed).toBe(true);
  });

  it('accepts a valid response exactly at the configured byte limit', async () => {
    const prefix = '{"code":200,"msg":"ok","requestId":"req-limit","data":{"items":[],"pageInfo":{"hasMore":false},"padding":"';
    const suffix = '"}}';
    const body = `${prefix}${'x'.repeat(512 - prefix.length - suffix.length)}${suffix}`;
    expect(new TextEncoder().encode(body)).toHaveLength(512);
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(body.length) });
      res.end(body);
    };
    await expect(client(2_000, 512).uns.recordFind({ collectionId: 'orders' })).resolves.toMatchObject({
      code: 200, requestId: 'req-limit', data: { items: [], pageInfo: { hasMore: false } },
    });
  });

  it('bounds a multi-chunk response and cancels before later chunks', async () => {
    let closed = false;
    let lateWrite: ReturnType<typeof setTimeout> | undefined;
    respond = (_req, res) => {
      res.once('close', () => { closed = true; if (lateWrite) clearTimeout(lateWrite); });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
      res.write('x'.repeat(300));
      res.write('y'.repeat(300));
      lateWrite = setTimeout(() => res.end('z'), 1_000);
    };
    await expect(client(2_000, 512).uns.recordFind({ collectionId: 'orders' })).rejects.toMatchObject({
      name: 'UnsV2Error', status: 200, code: 'UNS_V2_PROTOCOL_ERROR', retry: { safe: false },
    });
    await expect.poll(() => closed).toBe(true);
  });

  it('rejects an oversized declared response before reading its body', async () => {
    let closed = false;
    respond = (_req, res) => {
      res.once('close', () => { closed = true; });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '513' });
      res.write('x');
    };
    await expect(client(2_000, 512).uns.recordFind({ collectionId: 'orders' })).rejects.toMatchObject({
      name: 'UnsV2Error', status: 200, code: 'UNS_V2_PROTOCOL_ERROR', retry: { safe: false },
    });
    await expect.poll(() => closed).toBe(true);
  });

  it('does not follow redirects or resend mutations', async () => {
    const start = received.length;
    respond = (_req, res) => { res.writeHead(307, { Location: '/redirected' }); res.end('{}'); };
    await expect(client().uns.recordInsertOne({
      dryRun: false, collectionId: 'orders', data: { status: 'new' },
    })).rejects.toMatchObject({
      name: 'UnsV2OutcomeUnknownError', status: 307, operation: 'recordInsertOne',
      code: 'UNS_V2_PROTOCOL_ERROR', execution: 'unknown', outcomeUnknown: true,
    });
    expect(received.length - start).toBe(1);
  });

  it('does not retry a mutation when the socket closes after consuming the request', async () => {
    const start = received.length;
    respond = req => req.socket.destroy();
    await expect(client().uns.sampleAppend({
      dryRun: false, collectionId: 'telemetry', recordId: 'machine-1', items: [{ time: 1, data: { value: 3 } }],
    })).rejects.toMatchObject({ name: 'UnsV2OutcomeUnknownError', code: 'UNS_V2_TRANSPORT_ERROR' });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(received.length - start).toBe(1);
  });

  it('bounds the complete mutation exchange and never resends a stalled response body', async () => {
    const start = received.length;
    let closed = false;
    respond = (_req, res) => {
      res.once('close', () => { closed = true; });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"code":200,"msg":"partial"');
    };
    const error = await client(100).uns.recordDeleteOne({
      dryRun: false, collectionId: 'orders', filter: { _id: 'order-1' },
    }).catch(value => value);
    expect(error).toMatchObject({
      name: 'UnsV2OutcomeUnknownError', operation: 'recordDeleteOne',
      code: 'UNS_V2_TRANSPORT_TIMEOUT', status: 200, execution: 'unknown', retry: { safe: false }, outcomeUnknown: true,
    });
    await expect.poll(() => closed).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(received.length - start).toBe(1);
  });
});


describe('records:subscribe over the isolated HTTP transport', () => {
  const frame = (event: string, data: unknown, id?: string) => `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const change = { eventId: 'p-2', collectionId: 'orders', recordId: 'o-1', revision: 4, change: 'delete', occurredAt: 1700000000000 };

  it('is a GET stream outside the generated POST methods', () => {
    expect(Object.keys(UNS_V2_OPERATIONS)).not.toContain('recordSubscribe');
    expect(Object.keys(UNS_V2_OPERATIONS)).not.toContain('recordChangesPoll');
    expect(UNS_V2_STREAM_OPERATIONS.recordSubscribe.path).toBe('/openapi/v2/uns/records:subscribe');
  });

  it('sends repeated query parameters and Last-Event-ID, then parses frames until the server closes', async () => {
    const start = received.length;
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(frame('heartbeat', { at: 1 }, 'p-1'));
      res.write(frame('change', change, 'p-2'));
      res.end(frame('reset', { reason: 'SCOPE_CHANGED' }));
    };
    const events = [];
    for await (const event of rawClient().subscribeRecords({ collectionIds: ['orders'], recordIds: ['o-1', 'o-2'] }, { lastEventId: 'p-0' })) {
      events.push(event);
    }
    expect(events).toEqual([{ type: 'heartbeat', eventId: 'p-1' }, { type: 'change', ...change }, { type: 'reset', reason: 'SCOPE_CHANGED' }]);
    const sent = received[start];
    expect(sent.method).toBe('GET');
    expect(sent.path).toBe('/openapi/v2/uns/records:subscribe?collectionIds=orders&recordIds=o-1&recordIds=o-2');
    expect(sent.headers.accept).toBe('text/event-stream');
    expect(sent.headers['x-api-key']).toBe('workspace-bound-key');
    expect(sent.headers.authorization).toBeUndefined();
    expect(sent.headers['last-event-id']).toBe('p-0');
  });

  it.each([[429, 'OVERLOADED', true], [403, 'FORBIDDEN', false]])('raises a %s/%s refusal as a read error with its retry advice', async (status, code, safe) => {
    respond = (_req, res) => send(res, { code: status, msg: code, requestId: 'sub', data: null,
      error: { code, details: [], execution: 'notStarted', retry: safe ? { safe, afterMs: 500 } : { safe } } }, status);
    const error = await rawClient().subscribeRecords({ collectionIds: ['orders'] }).next().catch(value => value);
    expect(error).toBeInstanceOf(UnsV2Error);
    expect(error).not.toBeInstanceOf(UnsV2OutcomeUnknownError);
    expect(error).toMatchObject({ status, code, operation: 'recordSubscribe', execution: 'notStarted', retry: { safe } });
  });

  it('treats a malformed change frame as a protocol error safe to reconnect', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(frame('change', { ...change, revision: undefined }, 'p-2'));
    };
    const error = await rawClient().subscribeRecords({ collectionIds: ['orders'] }).next().catch(value => value);
    expect(error).toMatchObject({ name: 'UnsV2Error', code: 'UNS_V2_PROTOCOL_ERROR', retry: { safe: true } });
  });

  it('rejects requests over the contract limits before connecting, and lists no collection for all', async () => {
    const start = received.length;
    await expect(rawClient().subscribeRecords({ collectionIds: Array.from({ length: 65 }, (_, i) => `c${i}`) }).next()).rejects.toThrow(/1–64 collections/);
    await expect(rawClient().subscribeRecords({ collectionIds: ['a', 'b'], recordIds: ['r'] }).next()).rejects.toThrow(/exactly one collection/);
    await expect(rawClient().subscribeRecords({ recordIds: ['r'] }).next()).rejects.toThrow(/exactly one collection/);
    expect(received.length).toBe(start);
    respond = (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(); };
    for await (const _event of rawClient().subscribeRecords({})) void _event;
    expect(received[start].path).toBe('/openapi/v2/uns/records:subscribe');
  });

  it('ends a stream whose line never ends as a protocol error', async () => {
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('x'.repeat((1 << 20) + 10));
    };
    await expect(rawClient().subscribeRecords({ collectionIds: ['orders'] }).next()).rejects.toMatchObject({ code: 'UNS_V2_PROTOCOL_ERROR', retry: { safe: true } });
  });

  it('releases its abort listener when the stream ends', async () => {
    respond = (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(frame('heartbeat', { at: 1 }, 'p-1')); };
    const controller = new AbortController();
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, listener: EventListener, opts?: AddEventListenerOptions) => { added.push(listener); add(type, listener, opts); }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, listener: EventListener) => { removed.push(listener); remove(type, listener); }) as typeof signal.removeEventListener;
    for (let round = 0; round < 3; round += 1) {
      for await (const _event of rawClient().subscribeRecords({ collectionIds: ['orders'] }, { signal })) void _event;
    }
    expect(added.length).toBeGreaterThan(0);
    expect(added.every(listener => removed.includes(listener))).toBe(true);
  });
});


describe('samples:subscribe over the isolated HTTP transport', () => {
  it('streams requested points with exact Sample values and stops after reset', async () => {
    const start = received.length;
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('event: snapshot\ndata: {"state":"missing","collectionId":"machines","recordId":"b","freshness":"unknown"}\n\n');
      res.write('event: change\ndata: {"collectionId":"machines","recordId":"a","data":{"counter":9007199254740993},"time":1700000000000,"receivedAt":1700000000100,"quality":"Good","freshness":"fresh","streamEpoch":"epoch","sequence":"7"}\n\n');
      res.write('event: reset\ndata: {"reason":"AUTHORIZATION_LOST","retryable":false}\n\n');
      res.end('event: heartbeat\ndata: {}\n\n');
    };
    const events = [];
    for await (const event of client().uns.subscribeSamples({ collectionId: 'machines', recordIds: ['a', 'b'], freshnessMs: 1000 })) events.push(event);
    expect(events).toHaveLength(3);
    expect(events[0]).toEqual({ type: 'snapshot', state: 'missing', collectionId: 'machines', recordId: 'b', freshness: 'unknown' });
    expect(events[1]).toMatchObject({ type: 'change', recordId: 'a', quality: 'Good', freshness: 'fresh', sequence: '7' });
    if (events[1].type !== 'change') throw new Error('expected change');
    expect(events[1].data.counter).toBeInstanceOf(UnsV2RawNumber);
    expect(String(events[1].data.counter)).toBe('9007199254740993');
    expect(events[2]).toEqual({ type: 'reset', reason: 'AUTHORIZATION_LOST', retryable: false });
    expect(received[start].path).toBe('/openapi/v2/uns/samples:subscribe?collectionId=machines&recordIds=a&recordIds=b&freshnessMs=1000');
    expect(received[start].headers['x-api-key']).toBe('workspace-bound-key');
    expect(received[start].headers['last-event-id']).toBeUndefined();
  });

  it('accepts managed subscriptions and reports the server retry decision', async () => {
    const start = received.length;
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('event: reset\ndata: {"reason":"STREAM_EXPIRED","retryable":true}\n\n');
    };
    const events = [];
    for await (const event of rawClient().subscribeSamples({ subscriptionId: 'sub-1', includeSnapshot: false })) events.push(event);
    expect(events).toEqual([{ type: 'reset', reason: 'STREAM_EXPIRED', retryable: true }]);
    expect(received[start].path).toBe('/openapi/v2/uns/samples:subscribe?subscriptionId=sub-1&includeSnapshot=false');
  });

  it('rejects malformed, out-of-scope and invalid requests', async () => {
    const start = received.length;
    await expect(rawClient().subscribeSamples({ collectionId: 'c', recordIds: ['a', 'a'] }).next()).rejects.toThrow(/distinct/);
    await expect(rawClient().subscribeSamples({ collectionId: 'c', recordIds: ['a'], freshnessMs: 0 }).next()).rejects.toThrow(/freshnessMs/);
    expect(received.length).toBe(start);
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('event: reset\ndata: {"reason":"AUTHORIZATION_LOST"}\n\n');
    };
    await expect(rawClient().subscribeSamples({ subscriptionId: 'sub-1' }).next()).rejects.toMatchObject({ code: 'UNS_V2_PROTOCOL_ERROR' });
    respond = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('event: snapshot\ndata: {"state":"missing","collectionId":"other","recordId":"a","freshness":"unknown"}\n\n');
    };
    await expect(rawClient().subscribeSamples({ collectionId: 'c', recordIds: ['a'] }).next()).rejects.toMatchObject({ code: 'UNS_V2_PROTOCOL_ERROR', retry: { safe: false } });
  });
});
