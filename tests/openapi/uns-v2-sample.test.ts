import { expect, it, vi } from 'vitest';
import { createClient, UnsV2Error, UnsV2OutcomeUnknownError, UnsV2RawNumber, type UnsV2SampleStream } from '../../src/index.js';

const apiHost = 'https://sample.invalid';
const apiKey = 'fixture-sample-key';
const headers = { 'Content-Type': 'text/event-stream' };
const envelope = (data: unknown) => Response.json({ code: 200, msg: 'OK', requestId: 'fixture', data });

async function collect(stream: UnsV2SampleStream) {
  const events = [];
  for await (const event of stream.events) events.push(event);
  return events;
}

it('opens one Sample connection and reopens the same managed scope for a fresh snapshot', async () => {
  const snapshot = { collectionId: 'collection-a', recordId: 'record-1', state: 'missing', freshness: 'unknown' };
  const change = { collectionId: 'collection-a', recordId: 'record-1', time: 123, receivedAt: 124, sequence: '9007199254740993', data: { value: 300 } };
  const reset = { reason: 'AUTHORIZATION_LOST', retryable: false };
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('manual');
    expect(Object.fromEntries(new Headers(init?.headers))).toEqual({ accept: 'text/event-stream', 'x-api-key': apiKey });
    return new Response([
      ': keepalive', '',
      'event: snapshot', 'data: ' + JSON.stringify(snapshot), '',
      'event: change', 'data: ' + JSON.stringify(change), '',
      'event: reset', 'data: ' + JSON.stringify(reset), '',
      'event: change', 'data: ' + JSON.stringify(change), '', '',
    ].join('\n'), { headers });
  });
  const { uns } = createClient({ apiHost, apiKey, fetch });
  const direct = await uns.openSampleStream({ collectionId: 'collection-a', recordIds: ['record-1', 'record-2'], freshnessMs: 0 });
  const directQuery = new URL(String(fetch.mock.calls[0][0])).searchParams;
  expect(directQuery.getAll('recordIds')).toEqual(['record-1', 'record-2']);
  expect(directQuery.has('freshnessMs')).toBe(false);
  const frames = [{ event: 'snapshot', data: snapshot }, { event: 'change', data: change }, { event: 'reset', data: reset }];
  expect(await collect(direct)).toEqual(frames);
  const request = { subscriptionId: 'scope', includeSnapshot: true, freshnessMs: 1000 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = await uns.openSampleStream(request);
    expect(await collect(current)).toEqual(frames);
  }
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls.slice(1).map(([url]) => String(url))).toEqual(Array(2).fill(
    apiHost + '/openapi/v2/uns/samples:subscribe?subscriptionId=scope&includeSnapshot=true&freshnessMs=1000',
  ));
});

it('preserves exact business numbers and ordinary metadata in Sample snapshot and change frames', async () => {
  const fields = '"collectionId":"collection-a","recordId":"record-1","time":123,"receivedAt":124,'
    + '"sequence":"9007199254740993","data":{"counter":9007199254740993,"revision":1.0000000000000001,"value":23.5}';
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response([
    'event: snapshot', 'data: {"state":"present",' + fields + '}', '',
    'event: change', 'data: {' + fields + '}', '', '',
  ].join('\n'), { headers }));
  const { uns } = createClient({ apiHost, apiKey, fetch });
  const stream = await uns.openSampleStream({ subscriptionId: 'scope' });
  const expected = {
    collectionId: 'collection-a',
    recordId: 'record-1',
    time: 123,
    receivedAt: 124,
    sequence: '9007199254740993',
    data: { counter: new UnsV2RawNumber('9007199254740993'), revision: new UnsV2RawNumber('1.0000000000000001'), value: 23.5 },
  };
  expect(await collect(stream)).toStrictEqual([
    { event: 'snapshot', data: { state: 'present', ...expected } },
    { event: 'change', data: expected },
  ]);
});

it('cancels a pending Sample read and a stream left unconsumed after headers', async () => {
  const cancel = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => (
    new Response(new ReadableStream({ cancel }), { headers })
  ));
  const { uns } = createClient({ apiHost, apiKey, fetch });
  const lifetime = new AbortController();
  const stream = await uns.openSampleStream({ subscriptionId: 'scope' }, { signal: lifetime.signal });
  const read = stream.events[Symbol.asyncIterator]().next();
  lifetime.abort();
  expect((await read).done).toBe(true);
  const unused = await uns.openSampleStream({ subscriptionId: 'scope' });
  unused.close();
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['close', 'abort'] as const)('discards buffered Sample frames after %s', async action => {
  const cancel = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {}\n\nevent: change\ndata: {}\n\n'));
    },
    cancel,
  }), { headers }));
  const { uns } = createClient({ apiHost, apiKey, fetch });
  const controller = new AbortController();
  const options = action === 'abort' ? { signal: controller.signal } : undefined;
  const stream = await uns.openSampleStream({ subscriptionId: 'scope' }, options);
  const events = stream.events[Symbol.asyncIterator]();
  try {
    expect(await events.next()).toEqual({ done: false, value: { event: 'snapshot', data: {} } });
    if (action === 'close') stream.close();
    else controller.abort();
    expect(await events.next()).toEqual({ done: true, value: undefined });
  } finally {
    await events.return?.();
  }
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['close', 'abort'] as const)('discards the first in-flight Sample frame on %s', async action => {
  const cancel = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {}\n\n'));
    },
    cancel,
  }), { headers }));
  const { uns } = createClient({ apiHost, apiKey, fetch });
  const controller = new AbortController();
  const options = action === 'abort' ? { signal: controller.signal } : undefined;
  const stream = await uns.openSampleStream({ subscriptionId: 'scope' }, options);
  const iterator = stream.events[Symbol.asyncIterator]();
  try {
    const pending = iterator.next();
    queueMicrotask(() => {
      if (action === 'close') stream.close();
      else controller.abort();
    });
    expect(await pending).toEqual({ done: true, value: undefined });
  } finally {
    await iterator.return?.();
  }
  expect(cancel).toHaveBeenCalledOnce();
});

it('uses one request per managed action and exposes authoritative CAS and unknown outcomes', async () => {
  const created = { subscriptionId: 'scope', recordIds: [], version: 1, expiresAt: '2026-12-24T14:00:00Z' };
  const definition = { ...created, collectionId: 'collection-a', recordIds: ['record-1'], version: 2 };
  const fetch = vi.fn<typeof globalThis.fetch>();
  fetch.mockResolvedValueOnce(envelope(created));
  fetch.mockResolvedValueOnce(envelope(definition));
  fetch.mockResolvedValueOnce(Response.json({
    code: 409, msg: 'Conflict', requestId: 'conflict',
    error: { code: 'fixture_conflict', details: [], execution: 'rolledBack', retry: { safe: false } },
  }, { status: 409 }));
  fetch.mockRejectedValueOnce(new Error('connection lost'));
  fetch.mockResolvedValueOnce(envelope(definition));
  fetch.mockResolvedValueOnce(envelope({ ...definition, recordIds: ['record-2'], version: 3 }));
  fetch.mockResolvedValueOnce(envelope({ deleted: true }));
  const { uns } = createClient({ apiHost, apiKey, fetch });
  const ref = { subscriptionId: 'scope' };
  const register = { ...ref, collectionId: 'collection-a', recordIds: ['record-1'], expectedVersion: 1 };
  const unregister = { ...register, recordIds: ['record-2'], expectedVersion: 2 };
  expect((await uns.sampleSubscriptionCreate({})).data).toEqual(created);
  expect((await uns.sampleSubscriptionRegister(register)).data).toEqual(definition);
  await expect(uns.sampleSubscriptionRegister(register)).rejects.toMatchObject({
    status: 409, requestId: 'conflict', operation: 'sampleSubscriptionRegister', execution: 'rolledBack', retry: { safe: false },
  });
  await expect(uns.sampleSubscriptionRegister({ ...register, expectedVersion: 2 })).rejects.toBeInstanceOf(UnsV2OutcomeUnknownError);
  expect((await uns.sampleSubscriptionGet(ref)).data).toEqual(definition);
  expect((await uns.sampleSubscriptionUnregister(unregister)).data).toMatchObject({ recordIds: ['record-2'], version: 3 });
  expect((await uns.sampleSubscriptionDelete(ref)).data.deleted).toBe(true);
  expect(fetch.mock.calls.map(([url, init]) => [String(url).split('sample-subscriptions')[1], init?.method, JSON.parse(String(init?.body))])).toEqual([
    ['', 'POST', {}], [':register', 'POST', register], [':register', 'POST', register],
    [':register', 'POST', { ...register, expectedVersion: 2 }], [':get', 'POST', ref],
    [':unregister', 'POST', unregister], [':delete', 'POST', ref],
  ]);
});

it('distinguishes a revoked stream from a malformed frame without retrying either', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  fetch.mockResolvedValueOnce(Response.json({
    code: 403, msg: 'Denied', requestId: 'denied',
    error: { code: 'fixture_denied', details: [], execution: 'notStarted', retry: { safe: false } },
  }, { status: 403 }));
  fetch.mockResolvedValueOnce(new Response('event: change\ndata: {\n\n', { headers }));
  const { uns } = createClient({ apiHost, apiKey, fetch });
  const request = { subscriptionId: 'scope' };
  const denied = await uns.openSampleStream(request).catch(error => error);
  expect(denied).toBeInstanceOf(UnsV2Error);
  expect(denied).toMatchObject({ operation: 'sampleSubscribe', status: 403, requestId: 'denied', retry: { safe: false } });
  const stream = await uns.openSampleStream(request);
  await expect(collect(stream)).rejects.toMatchObject({ code: 'UNS_V2_INVALID_SAMPLE_FRAME', retry: { safe: false } });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['', 'data:\n'])('rejects a reset with no JSON payload (%j) and discards later frames', async data => {
  const cancel = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: reset\n' + data + '\nevent: change\ndata: {}\n\n'));
    },
    cancel,
  }), { headers }));
  const { uns } = createClient({ apiHost, apiKey, fetch });
  const stream = await uns.openSampleStream({ subscriptionId: 'scope' });
  const events = stream.events[Symbol.asyncIterator]();
  try {
    await expect(events.next()).rejects.toMatchObject({ code: 'UNS_V2_INVALID_SAMPLE_FRAME', retry: { safe: false } });
    expect(await events.next()).toEqual({ done: true, value: undefined });
  } finally {
    stream.close();
  }
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
});
