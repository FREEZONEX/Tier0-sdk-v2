const sampleSubscriptionsPath = '/openapi/v2/uns/sample-subscriptions';

export const sampleSubscriptionOperations = {
  sampleSubscriptionCreate: { path: sampleSubscriptionsPath, mutation: true },
  sampleSubscriptionRegister: { path: sampleSubscriptionsPath + ':register', mutation: true },
  sampleSubscriptionUnregister: { path: sampleSubscriptionsPath + ':unregister', mutation: true },
  sampleSubscriptionGet: { path: sampleSubscriptionsPath + ':get', mutation: false },
  sampleSubscriptionDelete: { path: sampleSubscriptionsPath + ':delete', mutation: true },
} as const;

export type UnsV2SampleSubscriptionOperation = keyof typeof sampleSubscriptionOperations;

export const sampleMethodNames = [
  'openSampleStream', 'sampleSubscriptionCreate', 'sampleSubscriptionRegister',
  'sampleSubscriptionUnregister', 'sampleSubscriptionGet', 'sampleSubscriptionDelete',
] as const;

export interface UnsV2SampleSubscriptionRef {
  subscriptionId: string;
}

export interface UnsV2SampleSubscriptionRegisterRequest extends UnsV2SampleSubscriptionRef {
  collectionId: string;
  recordIds: readonly string[];
  expectedVersion: number;
}

/** Register and unregister share the same CAS update request. */
export type UnsV2SampleSubscriptionUpdateRequest = UnsV2SampleSubscriptionRegisterRequest;

export interface UnsV2SampleSubscriptionDefinition extends UnsV2SampleSubscriptionRef {
  version: number;
  expiresAt: string;
  collectionId?: string;
  recordIds: string[];
}

export interface UnsV2SampleEnvelope<Data> {
  code: 200;
  msg: string;
  requestId: string;
  data: Data;
}

export type UnsV2SampleSubscribeRequest = (
  | { subscriptionId: string; collectionId?: never; recordIds?: never }
  | { subscriptionId?: never; collectionId: string; recordIds: readonly string[] }
) & {
  includeSnapshot?: boolean;
  /** Freshness window since receivedAt. Omitted or 0 leaves freshness unknown. */
  freshnessMs?: number;
};

export interface UnsV2SampleEvent {
  event: 'snapshot' | 'change' | 'heartbeat' | 'reset';
  /** Frame payload as sent by UNS. Sample values follow the collection's schema. */
  data: unknown;
}

export interface UnsV2SampleStream {
  /** The events from this connection. Consume once. */
  events: AsyncIterable<UnsV2SampleEvent>;
  /** Cancels the connection, including while waiting for the next frame. */
  close(): void;
}

function assertSampleIdentity(id: string): void {
  if (typeof id !== 'string' || !id || /[\p{Cc}\p{White_Space}]/u.test(id) || new TextEncoder().encode(id).length > 128) {
    throw new TypeError('Tier0 SDK: Sample identities must be non-empty and at most 128 bytes without spaces or control characters.');
  }
}

export function sampleStreamPath(request: UnsV2SampleSubscribeRequest): string {
  const { subscriptionId, collectionId, recordIds, includeSnapshot, freshnessMs } = request;
  const query = new URLSearchParams();
  if (subscriptionId !== undefined) {
    assertSampleIdentity(subscriptionId);
    if (collectionId !== undefined || recordIds !== undefined) {
      throw new TypeError('Tier0 SDK: specify a subscriptionId or a collectionId with recordIds.');
    }
    query.set('subscriptionId', subscriptionId);
  } else {
    assertSampleIdentity(collectionId);
    if (!Array.isArray(recordIds) || recordIds.length < 1 || recordIds.length > 200 || new Set(recordIds).size !== recordIds.length) {
      throw new TypeError('Tier0 SDK: a direct Sample stream requires 1–200 unique recordIds.');
    }
    query.set('collectionId', collectionId);
    for (const id of recordIds) {
      assertSampleIdentity(id);
      query.append('recordIds', id);
    }
  }
  if (includeSnapshot !== undefined) query.set('includeSnapshot', String(includeSnapshot));
  if (freshnessMs !== undefined && freshnessMs !== 0) {
    if (!Number.isSafeInteger(freshnessMs) || freshnessMs < 1 || freshnessMs > 86_400_000) {
      throw new TypeError('Tier0 SDK: Sample freshnessMs must be between 0 and 86400000.');
    }
    query.set('freshnessMs', String(freshnessMs));
  }
  return '/openapi/v2/uns/samples:subscribe?' + query;
}
