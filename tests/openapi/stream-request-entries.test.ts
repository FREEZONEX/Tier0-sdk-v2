import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureClient } from '../../src/openapi/client.js';
import { createClient, StreamRequestError, STREAM_REQUEST_CODES_ENV } from '../../src/index.js';

const APPROVE = 'stream.0123456789abcdef0123456789abcdef';
const LIST = 'stream.fedcba9876543210fedcba9876543210';
const contract = (code: string) => ({
  code, name: 'Approve', description: '', contractVersion: 'v1',
  inputSchema: { type: 'object' }, outputSchema: {}, timeoutMs: 12000, status: 'active',
});
const result = (code: string) => ({ code, contractVersion: 'v1', result: null, runID: 'run-1', status: 'completed', replayed: false });
const client = () => createClient({ apiHost: 'https://cloud.example', apiKey: 'fixture-key' });
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const codes = (map: Record<string, string>) => JSON.stringify({ v: 1, codes: map });

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); configureClient({}); });

describe('StreamRequest {stream, entry} selector', () => {
  it('maps the declaration entry to its code and sends the ordinary request', async () => {
    vi.stubEnv(STREAM_REQUEST_CODES_ENV, codes({ 'orders/approve': APPROVE, 'orders/list': LIST }));
    const fetch = vi.fn().mockImplementation(async (url: string) => reply(url.endsWith('/invoke') ? result(APPROVE) : contract(APPROVE)));
    vi.stubGlobal('fetch', fetch);
    const handle = client().streams.requests.use({ stream: 'orders', entry: 'approve' });
    expect(await handle.invoke({ orderId: 'o-1' })).toEqual(result(APPROVE));
    expect(await handle.describe()).toEqual(contract(APPROVE));
    expect(fetch.mock.calls.map(call => call[0])).toEqual([
      `https://cloud.example/openapi/v2/stream-requests/${APPROVE}/invoke`,
      `https://cloud.example/openapi/v2/stream-requests/${APPROVE}/describe`,
    ]);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ input: { orderId: 'o-1' } });
  });

  it('reads the map on every call instead of caching it', async () => {
    const fetch = vi.fn().mockImplementation(async (url: string) => reply(contract(url.includes(APPROVE) ? APPROVE : LIST)));
    vi.stubGlobal('fetch', fetch);
    const handle = client().streams.requests.use({ stream: 'orders', entry: 'approve' });
    await expect(handle.describe()).rejects.toMatchObject({ errorCode: 'STREAM_REQUEST_ENTRY_UNMAPPED' });
    vi.stubEnv(STREAM_REQUEST_CODES_ENV, codes({ 'orders/approve': APPROVE }));
    await handle.describe();
    vi.stubEnv(STREAM_REQUEST_CODES_ENV, codes({ 'orders/approve': LIST }));
    await handle.describe();
    expect(fetch.mock.calls.map(call => call[0])).toEqual([
      `https://cloud.example/openapi/v2/stream-requests/${APPROVE}/describe`,
      `https://cloud.example/openapi/v2/stream-requests/${LIST}/describe`,
    ]);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['malformed JSON', '{"v":1,'],
    ['unknown version', JSON.stringify({ v: 2, codes: { 'orders/approve': APPROVE } })],
    ['no codes object', JSON.stringify({ v: 1, codes: [APPROVE] })],
    ['absent key', codes({ 'orders/list': LIST })],
    ['key of another stream', codes({ 'order/approve': APPROVE })],
    ['empty codes', JSON.stringify({ v: 1, codes: {} })],
    ['invalid code value', codes({ 'orders/approve': 'Not A Code/../x' })],
    ['non-string code value', JSON.stringify({ v: 1, codes: { 'orders/approve': 7 } })],
  ])('rejects %s maps with STREAM_REQUEST_ENTRY_UNMAPPED before networking', async (_name, value) => {
    if (value !== undefined) vi.stubEnv(STREAM_REQUEST_CODES_ENV, value);
    else expect(process.env[STREAM_REQUEST_CODES_ENV]).toBeUndefined();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const handle = client().streams.requests.use({ stream: 'orders', entry: 'approve' });
    for (const call of [() => handle.invoke({}), () => handle.describe()]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StreamRequestError);
      expect(error).toMatchObject({
        errorCode: 'STREAM_REQUEST_ENTRY_UNMAPPED', execution: 'notStarted', status: 0,
        outcomeUnknown: false, retryable: false,
      });
      expect((error as Error).message).toContain('orders/approve');
      if (value) expect((error as Error).message).not.toContain(value);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reports UNMAPPED where no process environment exists (browser bundles)', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const handle = client().streams.requests.use({ stream: 'orders', entry: 'approve' });
    vi.stubEnv(STREAM_REQUEST_CODES_ENV, codes({ 'orders/approve': APPROVE }));
    const saved = globalThis.process;
    let error: unknown;
    try {
      vi.stubGlobal('process', undefined);
      error = await handle.describe().catch((e: unknown) => e);
    } finally {
      vi.stubGlobal('process', saved);
    }
    expect(error).toMatchObject({ errorCode: 'STREAM_REQUEST_ENTRY_UNMAPPED', execution: 'notStarted' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the code selector unchanged and ignores the map for it', async () => {
    vi.stubEnv(STREAM_REQUEST_CODES_ENV, '{broken');
    const fetch = vi.fn().mockResolvedValue(reply(contract('pump.start')));
    vi.stubGlobal('fetch', fetch);
    await client().streams.requests.use({ code: 'pump.start' }).describe();
    expect(fetch.mock.calls[0][0]).toBe('https://cloud.example/openapi/v2/stream-requests/pump.start/describe');
  });

  it('rejects selector shapes with TypeError synchronously', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubEnv(STREAM_REQUEST_CODES_ENV, codes({ 'orders/approve': APPROVE }));
    for (const selector of [
      { code: APPROVE, stream: 'orders', entry: 'approve' },
      { code: APPROVE, entry: 'approve' },
      { stream: 'orders' },
      { entry: 'approve' },
      {},
      { stream: '', entry: 'approve' },
      { stream: 'orders', entry: '' },
      { stream: 'orders/approve', entry: 'x' },
      { stream: 'orders', entry: 1 },
      { stream: 'orders', entry: 'approve', version: '2' },
      { stream: 'x'.repeat(129), entry: 'approve' },
      null,
      'orders/approve',
    ]) {
      expect(() => client().streams.requests.use(selector as never)).toThrow(TypeError);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
