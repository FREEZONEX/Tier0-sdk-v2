import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, TransportError, createClient } from '../src/index.js';
import { OPENAPI_OPERATIONS } from '../src/openapi/api.generated.js';
import type { components } from '../src/openapi/types.generated.js';

const received: { url: string; method: string; body: string; headers: IncomingMessage['headers'] }[] = [];
let respond: (res: ServerResponse, req: IncomingMessage) => void;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  received.push({ url: req.url!, method: req.method!, body, headers: req.headers });
  respond(res, req);
});
let apiHost: string;
beforeAll(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  apiHost = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
beforeEach(() => { received.length = 0; respond = res => res.end('{"code":200,"msg":"ok","data":{}}'); });
const sdk = () => createClient({ apiHost, apiKey: 'test-only-key', transportTimeoutMs: 500 });
const json = (res: ServerResponse, value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };

describe('new architecture v1 on a real HTTP fixture', () => {
  it('unwraps the runtime envelope and preserves large identity integers', async () => {
    respond = res => res.end('{"code":200,"msg":"ok","data":{"userID":9007199254740993,"workspaceID":12,"userName":"Operator"}}');
    const user = await sdk().system.whoami();
    expect(user.userID).toBe(9007199254740993n);
    expect(user.workspaceID).toBe(12);
    expect(received[0]).toMatchObject({ method: 'POST', url: '/openapi/v2/auth/whoami', body: '{}' });
    expect(received[0].headers['x-api-key']).toBe('test-only-key');
    expect(received[0].headers.authorization).toBeUndefined();
  });
  it('serializes signed 64-bit request IDs as exact JSON numbers', async () => {
    respond = res => json(res, { code: 200, msg: '', data: { success: true } });
    await sdk().mqttAuth.delete({ id: 9007199254740993n });
    expect(received[0].body).toBe('{"id":9007199254740993}');
    await expect(sdk().mqttAuth.delete({ id: Number.MAX_SAFE_INTEGER + 1 })).rejects.toThrow();
    expect(received).toHaveLength(1);
  });
  it('rejects HTTP 200 business errors instead of resolving success', async () => {
    respond = res => json(res, { code: 40301, msg: 'permission denied' });
    await expect(sdk().system.whoami()).rejects.toMatchObject({ status: 200, code: 40301, msg: 'permission denied' });
  });
  it('preserves direct notification error codes', async () => {
    respond = res => json(res, { errorCode: 'NOTIFICATION_NOT_ALLOWED', message: 'not allowed' }, 403);
    await expect(sdk().notifications.get({ messageId: '1' })).rejects.toMatchObject({ status: 403, errorCode: 'NOTIFICATION_NOT_ALLOWED' });
  });
  it('does not fall back to web when the site rejects a mixed office notification', async () => {
    respond = res => json(res, { errorCode: 'INVALID_REQUEST', message: 'office notifications unavailable' }, 400);
    await expect(sdk().notifications.send({
      recipientUserId: '1', type: 'inbox', title: 'Task', content: 'Done',
      idempotencyKey: 'event-1', channels: ['web', 'feishu'],
      feishu: { summary: 'Order WX-1 assigned', recordPath: '/orders/WX-1' },
    })).rejects.toMatchObject({ status: 400, errorCode: 'INVALID_REQUEST' });
    expect(received.map(request => JSON.parse(request.body).channels)).toEqual([['web', 'feishu']]);
  });
  it.each<[components['schemas']['SendNotificationReq']['channels'], string[]]>([
    [undefined, ['web', 'mobile']], [[], []], [['web'], ['web']], [['mobile', 'mobile'], ['mobile']],
    [['feishu'], ['feishu']], [['dingtalk'], ['dingtalk']], [['wecom'], ['wecom']],
    [['feishu', 'web', 'feishu', 'mobile'], ['feishu', 'web', 'mobile']],
  ])('normalizes notification channels %j', async (channels, expected) => {
    respond = res => json(res, { messageId: '1', status: 'accepted', createdAt: 'now' });
    const body = { recipientUserId: '1', title: 'Task', content: 'Hello', type: 'inbox', idempotencyKey: 'intent-1', channels };
    const response = await sdk().notifications.send(body);
    expect(response.messageId).toBe('1');
    expect(JSON.parse(received[0].body).channels).toEqual(expected);
    expect(body.channels).toEqual(channels);
  });
  it('forwards explicit feishu card payload and decodes channel attemptCount on get', async () => {
    respond = (res, req) => {
      if (req.url === '/openapi/v2/notifications/send') {
        json(res, { messageId: '99', status: 'accepted', createdAt: '2026-12-22T08:00:00Z' });
        return;
      }
      json(res, {
        messageId: '99', type: 'inbox', status: 'sent', createdAt: '2026-12-22T08:00:00Z',
        channels: [{ channel: 'feishu', platform: 'feishu', status: 'accepted', targetCount: 1, successCount: 1, attemptCount: 2 }],
      });
    };
    const feishu = { title: '待维修', summary: '包装机 03 工单 WX-018 已分派', buttonText: '查看工单', recordPath: '/orders/WX-018' };
    await sdk().notifications.send({
      recipientUserId: '1', type: 'inbox', title: '待维修', content: '站内详细正文',
      idempotencyKey: 'wo-wx-018', channels: ['feishu'], feishu,
    });
    expect(JSON.parse(received[0].body)).toMatchObject({ channels: ['feishu'], feishu });
    const receipt = await sdk().notifications.get({ messageId: '99' });
    expect(receipt.channels?.[0]).toMatchObject({ channel: 'feishu', status: 'accepted', attemptCount: 2 });
  });
  it('keeps default web/mobile channels without auto-adding feishu even when feishu card is provided', async () => {
    respond = res => json(res, { messageId: '100', status: 'accepted', createdAt: '2026-12-22T08:00:00Z' });
    await sdk().notifications.send({
      recipientUserId: '1', type: 'inbox', title: '待维修', content: '站内详细正文',
      idempotencyKey: 'order-100-default',
      feishu: { summary: '安全摘要', recordPath: '/orders/100' },
    });
    expect(JSON.parse(received[0].body).channels).toEqual(['web', 'mobile']);
  });
  it('rejects Desktop-only channels and invalid feishu card shapes before network access', async () => {
    await expect(sdk().notifications.send({ channels: ['desktop'] } as never)).rejects.toThrow('channels');
    for (const badFeishu of ['bad', null, []]) {
      await expect(sdk().notifications.send({ channels: ['feishu'], feishu: badFeishu } as never)).rejects.toThrow('feishu');
    }
    expect(received).toHaveLength(0);
  });
  it('checks Feishu readiness with 1/2 boolean mapping, recipients array, and optional default input', async () => {
    respond = res => json(res, {
      featureAvailable: 1,
      workspaceReady: 1,
      reason: 'ready',
      recipients: [
        { userId: '9007199254740993', ready: 1 },
        { userId: '9007199254740994', ready: 2 },
      ],
    });
    const result = await sdk().notifications.checkFeishuReadiness({ recipientUserIds: ['9007199254740993', '9007199254740994'] });
    expect(received[0]).toMatchObject({ method: 'POST', url: '/openapi/v2/notifications/feishu/readiness' });
    expect(JSON.parse(received[0].body)).toEqual({ recipientUserIds: ['9007199254740993', '9007199254740994'] });
    expect(result).toEqual({
      featureAvailable: true,
      workspaceReady: true,
      reason: 'ready',
      recipients: [
        { userId: '9007199254740993', ready: true },
        { userId: '9007199254740994', ready: false },
      ],
    });
    expect(OPENAPI_OPERATIONS.notificationsFeishuReadiness.readonly).toBe(true);

    respond = res => json(res, { featureAvailable: 2, workspaceReady: 2, reason: 'site_not_supported' });
    const defaultResult = await sdk().notifications.checkFeishuReadiness();
    expect(JSON.parse(received[1].body)).toEqual({});
    expect(defaultResult).toEqual({
      featureAvailable: false,
      workspaceReady: false,
      reason: 'site_not_supported',
      recipients: [],
    });
  });
  it.each([
    ['site_not_supported', 2, 2],
    ['provider_unavailable', 2, 2],
    ['preview_mode', 1, 2],
    ['source_not_eligible', 1, 2],
    ['trial_plan', 1, 2],
    ['subscription_inactive', 1, 2],
    ['plan_not_eligible', 1, 2],
    ['workspace_unavailable', 1, 2],
    ['workspace_not_bound', 1, 2],
    ['installation_unavailable', 1, 2],
    ['ready', 1, 1],
  ])('passes through Feishu readiness reason %s', async (reason, featureAvailable, workspaceReady) => {
    respond = res => json(res, { featureAvailable, workspaceReady, reason, recipients: [] });
    const result = await sdk().notifications.checkFeishuReadiness({});
    expect(result).toEqual({
      featureAvailable: featureAvailable === 1,
      workspaceReady: workspaceReady === 1,
      reason,
      recipients: [],
    });
  });
  it('downgrades to not_supported on older backends returning 404 or 403 hosted_app_key_route_forbidden', async () => {
    const expected = { featureAvailable: false, workspaceReady: false, reason: 'not_supported', recipients: [] };

    // JSON 404 from an older backend without the readiness route
    respond = res => json(res, { errorCode: 'NOT_FOUND', message: 'route not found' }, 404);
    await expect(sdk().notifications.checkFeishuReadiness({ recipientUserIds: ['1'] })).resolves.toEqual(expected);

    // Non-JSON plain-text 404 from an older gateway
    respond = res => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('404 page not found'); };
    await expect(sdk().notifications.checkFeishuReadiness()).resolves.toEqual(expected);

    // 403 hosted_app_key_route_forbidden in message (gwsvr sbxerror format)
    respond = res => json(res, { code: 'FORBIDDEN', message: 'hosted_app_key_route_forbidden: this route is not available to hosted App keys' }, 403);
    await expect(sdk().notifications.checkFeishuReadiness({ recipientUserIds: ['1'] })).resolves.toEqual(expected);

    // 403 hosted_app_key_route_forbidden in errorCode
    respond = res => json(res, { errorCode: 'hosted_app_key_route_forbidden', message: 'forbidden' }, 403);
    await expect(sdk().notifications.checkFeishuReadiness()).resolves.toEqual(expected);
  });
  it('rethrows real errors and cancellation from checkFeishuReadiness without swallowing them', async () => {
    for (const [status, payload, expectedErrorCode] of [
      [400, { errorCode: 'INVALID_REQUEST', message: 'recipientUserIds must contain at most 50 items' }, 'INVALID_REQUEST'],
      [401, { errorCode: 'INVALID_CREDENTIAL', message: 'invalid key' }, 'INVALID_CREDENTIAL'],
      [403, { errorCode: 'NOTIFICATION_NOT_ALLOWED', message: 'missing notifications.send permission' }, 'NOTIFICATION_NOT_ALLOWED'],
      [403, { code: 'FORBIDDEN', message: 'local_dev_key_route_forbidden: this route is not available to local development App keys' }, undefined],
      [500, { errorCode: 'INTERNAL_ERROR', message: 'database unavailable' }, 'INTERNAL_ERROR'],
    ] as const) {
      respond = res => json(res, payload, status);
      await expect(sdk().notifications.checkFeishuReadiness({ recipientUserIds: ['1'] })).rejects.toMatchObject({
        status,
        ...(expectedErrorCode ? { errorCode: expectedErrorCode } : {}),
      });
    }

    // Invalid non-object input fails locally before network
    const before = received.length;
    await expect(sdk().notifications.checkFeishuReadiness(null as never)).rejects.toThrow(TypeError);
    await expect(sdk().notifications.checkFeishuReadiness([] as never)).rejects.toThrow(TypeError);
    expect(received).toHaveLength(before);

    // Pre-aborted signal throws TransportError without downgrading
    const controller = new AbortController();
    controller.abort();
    await expect(sdk().notifications.checkFeishuReadiness({}, { signal: controller.signal })).rejects.toMatchObject({
      errorCode: 'SDK_ABORTED',
      outcomeUnknown: false,
    });
  });
  it('routes agent and workspace members through generated contracts', async () => {
    await sdk().agent.jobs.list({ page: 1, size: 10 });
    await sdk().members.listWorkspace();
    expect(received.map(x => x.url)).toEqual(['/openapi/v2/agent/jobs/list', '/openapi/v2/platform/getMembers']);
    expect('launchpad' in sdk().api).toBe(false);
    expect('flow' in sdk()).toBe(false);
  });
  it('lists App access members by explicit appId and rejects undetermined lists as 503', async () => {
    const source = { type: 'group', groupId: 'g-1', groupName: 'Line A' };
    respond = res => json(res, { code: 200, msg: '', data: {
      appId: 'app-1', published: 1, productionVersionId: 'v-1', allActiveMembers: 2,
      roles: [{ roleId: 'r-1', roleKey: 'operator', roleName: 'Operator', status: 'active', memberCount: 1 }],
      list: [{ userId: '42', userName: 'alice', avatarUrl: 'https://oss.example.test/a.png?X-Amz-Signature=s', grantedAt: 1700000050000, roles: [{ roleId: 'r-1', roleKey: 'operator', roleName: 'Operator', sources: [source] }] }],
      total: 1, page: 1, size: 20,
    } });
    const request = { appId: 'app-1', roleKeys: ['operator'], grantedAtStart: 1700000000000, page: 1, size: 20 };
    const page = await sdk().members.listApp(request);
    expect(received[0]).toMatchObject({ method: 'POST', url: '/openapi/v2/apps/access-members/list' });
    expect(JSON.parse(received[0].body)).toEqual(request);
    expect(page.list[0]).toMatchObject({ userId: '42', avatarUrl: 'https://oss.example.test/a.png?X-Amz-Signature=s', grantedAt: 1700000050000 });
    expect(page.list[0].roles[0].sources).toEqual([source]);
    expect('apps' in sdk().api).toBe(false);
    for (const code of [3003016, 3003017]) {
      respond = res => json(res, { code, msg: 'App access list is unavailable' }, 503);
      await expect(sdk().members.listApp({ appId: 'app-1' })).rejects.toMatchObject({ status: 503, code });
    }
  });
  it.each([
    ['preview', undefined, 'draft'],
    ['deployed', undefined, 'production'],
    [undefined, undefined, undefined],
    ['staging', undefined, undefined],
    ['preview', 'production', 'production'],
    ['deployed', 'draft', 'draft'],
  ])('lists App members with TIER0_RUNTIME=%s and explicit scope %s as scope %s', async (runtime, explicit, expected) => {
    vi.stubEnv('TIER0_RUNTIME', runtime);
    try {
      await sdk().members.listApp({ appId: 'app-1', ...(explicit && { scope: explicit }) });
      expect(JSON.parse(received[0].body)).toStrictEqual({ appId: 'app-1', ...(expected && { scope: expected }) });
    } finally { vi.unstubAllEnvs(); }
  });
  it('encodes path and query values once', async () => {
    respond = res => json(res, { code: 200, msg: '', data: { fileUrl: 'https://storage.invalid/f' } });
    await sdk().files.url({ filePath: 'folder/a & #%2F.pdf', expiredSec: 30 });
    expect(received[0].url).toBe('/openapi/v2/assets/files/url?filePath=folder%2Fa+%26+%23%252F.pdf&expiredSec=30');
  });
  it('keeps credentials isolated across concurrent instances and snapshots configuration', async () => {
    const config = { apiHost, apiKey: 'first-key' };
    const first = createClient(config);
    config.apiKey = 'second-key';
    await Promise.all([first.system.whoami(), createClient(config).system.whoami()]);
    expect(received.map(x => x.headers['x-api-key']).sort()).toEqual(['first-key', 'second-key']);
  });
  it('does not follow redirects with API credentials', async () => {
    respond = res => { res.writeHead(302, { location: apiHost + '/credential-trap' }); res.end(); };
    await expect(sdk().system.whoami()).rejects.toMatchObject({ status: 302 });
    expect(received).toHaveLength(1);
  });
  it('marks a malformed mutation response as an unknown outcome without replay', async () => {
    respond = res => res.end('broken JSON');
    await expect(sdk().mqttAuth.create({ name: 'fixture' })).rejects.toMatchObject({ outcomeUnknown: true, errorCode: 'SDK_PROTOCOL' });
    expect(received).toHaveLength(1);
  });
  it('rejects malformed envelopes without returning undefined', async () => {
    respond = res => json(res, { code: 200, msg: '' });
    await expect(sdk().system.whoami()).rejects.toBeInstanceOf(TransportError);
  });
  it('does not send requests cancelled before execution', async () => {
    const controller = new AbortController(); controller.abort();
    await expect(sdk().system.whoami({ signal: controller.signal })).rejects.toMatchObject({ errorCode: 'SDK_ABORTED', outcomeUnknown: false });
    await expect(sdk().uns.recordFind({ collectionId: 'orders' }, { signal: controller.signal })).rejects.toThrow();
    expect(received).toHaveLength(0);
  });
  it('bounds custom fetch implementations that ignore AbortSignal', async () => {
    let calls = 0;
    const client = createClient({ apiHost, transportTimeoutMs: 30, fetch: async () => { calls++; return new Promise<Response>(() => undefined); } });
    await expect(client.mqttAuth.create({ name: 'fixture' })).rejects.toMatchObject({ errorCode: 'SDK_TIMEOUT', outcomeUnknown: true });
    expect(calls).toBe(1);
  });
  it('allows cancellation of an in-flight UNS write and never retries it', async () => {
    let calls = 0;
    const client = createClient({ apiHost, fetch: async () => { calls++; return new Promise<Response>(() => undefined); } });
    const controller = new AbortController();
    const promise = client.uns.recordInsertOne({ collectionId: 'orders', data: {} }, { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ code: 'UNS_V2_TRANSPORT_ABORTED', outcomeUnknown: true });
    expect(calls).toBe(1);
  });
  it('keeps retired and internal routes outside the generated SDK', () => {
    expect(Object.values(OPENAPI_OPERATIONS)).toHaveLength(46);
    for (const op of Object.values(OPENAPI_OPERATIONS)) {
      expect(op.path).toMatch(/^\/openapi\/v2\//);
      expect(op.path).not.toMatch(/\/gw\/|\/uns\/|\/flow\/|\/launchpad\//);
    }
  });
});
