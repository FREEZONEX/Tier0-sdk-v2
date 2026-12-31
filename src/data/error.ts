/**
 * Runtime failures of a data call, missing credentials included, are a
 * `DataError`. The SDK's UNS client does the HTTP exchange; its `UnsV2Error`
 * (kept as `cause`) is translated here, and the data layer raises its own codes
 * (BATCH_LIMIT_EXCEEDED, WRITE_ERRORS, ...). `status` is the HTTP status the App
 * should answer its own caller with. Writes that fail validation throw
 * `ZodError`; programming or platform errors, such as invalid client options or
 * a malformed data subject from the gateway, throw `TypeError`.
 */
import type { UnsV2Error, UnsV2Execution, UnsV2Retry } from '../uns-v2/client.js';

/**
 * Stable `data.reason` codes UNS adds when it refuses App data access; the
 * top-level code stays FORBIDDEN / NOT_FOUND. Only whole-request errors carry
 * them, never per-item results of a batch or transaction.
 */
export const ACCESS_REASONS = {
  /** 403: the collection exists, but this App's grant does not cover it or the operation. */
  notGranted: 'COLLECTION_NOT_GRANTED',
  /** 403 or 404: the collection is missing, or the write target is archived. */
  notFound: 'COLLECTION_NOT_FOUND',
  /** 403: the grant covers the operation, the App key lacks `data.missingPermission`. */
  permissionMissing: 'APP_PERMISSION_MISSING',
} as const;

/**
 * Draft / published face and shared-table `data.reason` codes. When UNS refuses
 * with one of these, it becomes the DataError `code` (the top-level UNS code
 * moves to `details.upstreamCode`), so an App can branch on the actual cause.
 * ACCESS_REASONS keep the top-level code for compatibility.
 */
export const FACE_REASONS = Object.freeze([
  'PREVIEW_PUBLISHED_WRITE_DENIED',
  'PREVIEW_PUBLISHED_READ_DENIED',
  'DEPLOYED_DRAFT_ACCESS_DENIED',
  'FACE_MISMATCH',
  'COLLECTION_NOT_PUBLISHED',
  'DRAFT_FACE_MIRRORED',
  'PERMISSION_LEVEL_UNSUPPORTED',
  'DRAFT_FACE_NOT_LINKABLE',
  'PREVIEW_READS_PUBLISHED_UNSUPPORTED',
  // Retired by Backend (replaced by PREVIEW_READS_PUBLISHED_UNSUPPORTED); kept for older servers.
  'PREVIEW_READS_PUBLISHED_REQUIRES_READ',
  'PREVIEW_READS_PUBLISHED_REQUIRES_USER',
  'APP_LINK_LIMIT_EXCEEDED',
  'NAME_IN_USE',
  'EXPECTED_REVISION_NOT_ALLOWED',
  'SCHEMA_REVISION_CHANGED',
  'SHARED_SCHEMA_CHANGE_REQUIRES_USER',
  'SCHEMA_CHANGE_REQUEST_CLOSED',
  'SHARED_DRAFT_CONFIRMATION_REQUIRED',
  'DRAFT_REVISION_CHANGED',
  'READ_DECLARATION_HAS_INDEXES',
  'FLEET_WRITE_CONFIRMATION_REQUIRED',
] as const);
const PROMOTED_REASONS: ReadonlySet<string> = new Set(FACE_REASONS);
const CODE_SHAPE = /^[A-Z][A-Z0-9_]{1,63}$/;

export class DataError extends Error {
  /** HTTP status the App should answer with (see `appStatus`). */
  readonly status: number;
  /** UNS error code, e.g. `DUPLICATE_KEY`, or a data-layer code. */
  readonly code: string;
  /** Stable `data.reason` code, e.g. `COLLECTION_NOT_FOUND` (see ACCESS_REASONS). */
  readonly reason?: string;
  /** HTTP status UNS answered with; 0 when no response arrived. */
  readonly upstreamStatus: number;
  readonly requestId?: string;
  /** Server-identified failing transaction step; absent when the failure is not attributed to a step. */
  readonly opId?: string;
  /**
   * How far the failed request got: `notStarted` / `rolledBack` changed
   * nothing, `committed` took effect, `unknown` (writes only) may have.
   * Data-layer refusals raised before sending are `notStarted`.
   */
  readonly execution: UnsV2Execution;
  /** Whether the same call may be repeated later, and after how long. The data layer already retried it. */
  readonly retry: UnsV2Retry;
  /** `execution === "unknown"`: a write may have landed. Read back before writing again. */
  readonly outcomeUnknown: boolean;
  /** Requests sent for this call, retries included; 0 when nothing was sent. */
  readonly attempts: number;
  /**
   * The idempotency key the write was sent with (generated unless the caller
   * gave one). After `outcomeUnknown`, sending the same write with this key
   * again cannot apply it twice.
   */
  readonly idempotencyKey?: string;
  /** The `data` object of the UNS error envelope, or data-layer details. */
  readonly details: Record<string, unknown>;

  constructor(init: {
    message: string;
    status: number;
    code: string;
    reason?: string;
    upstreamStatus?: number;
    requestId?: string;
    opId?: string;
    execution?: UnsV2Execution;
    retry?: UnsV2Retry;
    attempts?: number;
    idempotencyKey?: string;
    details?: Record<string, unknown>;
    cause?: unknown;
  }) {
    super(init.message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'DataError';
    this.status = init.status;
    this.code = init.code;
    this.reason = init.reason;
    this.upstreamStatus = init.upstreamStatus ?? 0;
    this.requestId = init.requestId;
    this.opId = init.opId;
    this.execution = init.execution ?? 'notStarted';
    this.retry = init.retry ?? { safe: false };
    this.outcomeUnknown = this.execution === 'unknown';
    this.attempts = init.attempts ?? 0;
    this.idempotencyKey = init.idempotencyKey;
    this.details = init.details ?? {};
  }
}

/** Platform states the App's caller cannot fix: they answer 503 whatever UNS answered. */
const PLATFORM_CODES = new Set(['APP_NOT_READY', 'DEPENDENCY_UNAVAILABLE', 'CREDENTIAL_CHANGED', 'OUTCOME_UNKNOWN', 'TEMPORARILY_UNAVAILABLE', 'INDEX_PREPARING', 'EXTERNAL_COLLECTION_UNBOUND', 'COLLECTION_UNBOUND']);

/**
 * Maps an upstream UNS status and code to the status the App answers its own
 * caller with. Credential failures are the platform's problem, not the user's
 * session, so a 401 from UNS becomes 502 instead of looking like a logout;
 * platform states (App not ready yet, a dependency down, the App key changed
 * mid-request) become 503 instead of looking like a denied action or a conflict.
 */
export function appStatus(upstream: number, code = ''): number {
  if (upstream === 401) return 502;
  if (PLATFORM_CODES.has(code)) return 503;
  if (upstream === 400 || upstream === 403 || upstream === 404 || upstream === 409 || upstream === 413 || upstream === 422 || upstream === 429) {
    return upstream;
  }
  if (upstream === 502 || upstream === 503 || upstream === 504) return 503;
  if (upstream >= 500) return 502;
  return upstream >= 400 ? 400 : 502;
}

const CODE_HINTS: Record<string, string> = {
  UPSERT_REQUIRES_UNIQUE_INDEX:
    'An upsert filter must contain `_id` or every field of a unique index that is already ready; a newly declared unique index may still be building.',
  DUPLICATE_KEY:
    'A unique index already holds this value. (From restore: an active record took the value meanwhile; nothing was restored.)',
  VERSION_CONFLICT: 'The record changed since it was read; reload it and retry with the new revision.',
  APP_GRANT_REVOKED:
    "A workspace admin revoked this App's access to the collection; it is not re-granted automatically. Ask the admin to restore the grant.",
  INDEX_QUOTA_EXCEEDED:
    'Declared unique and TTL indexes exceed the workspace index quota; platform-managed query indexes give way to them first. Drop unique or TTL declarations that are no longer needed, then apply that with schema:replace through the tier0 MCP.',
  INDEX_PREPARING:
    'The platform is building an index this query needs (e.g. a large `$lookup` target); retry after the advertised delay. Declaring an index is not required.',
  COLLECTION_TOO_LARGE:
    'Legacy recordsArchivedAt restoration handles at most 2000 records; current collection archive / restore retains records without that limit.',
  OVERLOADED:
    "This workspace's data requests are over their concurrency share; the data layer already waited and retried. Batch page reads with data.queryBatch and avoid per-record loops.",
  APP_NOT_READY: 'The platform is still preparing this App (e.g. right after an import); retry shortly.',
  EXTERNAL_COLLECTION_UNBOUND:
    'No data table is linked to this alias in the App data policy. Link an existing table in App settings → Data, or declare it with defineCollection.',
  COLLECTION_UNBOUND:
    'No data table is linked to this read declaration. Ask the user to link an existing table in App settings → Data (or pick one when importing); the client checks again every 30 s.',
  PREVIEW_PUBLISHED_WRITE_DENIED:
    'Preview only writes draft data; published data cannot be written from Preview under any grant. Publish the App to write published data.',
  PREVIEW_PUBLISHED_READ_DENIED:
    'Preview and draft runtimes only read and write draft data; published data cannot be read from Preview. Switch to published data (read-only) in the Builder data panel or view it in Data.',
  PREVIEW_READS_PUBLISHED_UNSUPPORTED:
    'previewReadsPublished has been retired; Preview and draft runtimes only read and write draft data. Switch to published data (read-only) in the Builder data panel or view it in Data.',
  DEPLOYED_DRAFT_ACCESS_DENIED: 'The published App only uses published data; draft data belongs to Preview.',
  COLLECTION_NOT_PUBLISHED: 'This table has no published data yet; publishing the App publishes its structure.',
  SHARED_SCHEMA_CHANGE_REQUIRES_USER:
    'Other Apps also link this table; only a user can change its structure, from the UNS console or a confirmation card.',
  SCHEMA_REVISION_CHANGED: 'The table structure changed since the change was previewed; check it again before confirming.',
  READ_DECLARATION_HAS_INDEXES: 'A read declaration cannot declare indexes; drop them or declare access: "readwrite".',
  QUERY_TIMEOUT: 'Narrow the query: add a more selective condition, a smaller limit or maxCount. The platform builds query indexes for recurring slow queries; do not declare them.',
  OUTCOME_UNKNOWN: 'The write may have committed; read the record back before writing again.',
};

/**
 * Deterministic 503 raised when an undeclared `{ alias }` reference is missing, revoked, or unavailable in
 * `/uns/app/context`. Read declarations raise COLLECTION_UNBOUND instead; treat both as "not linked".
 */
export function externalCollectionUnboundError(alias: string, cause?: unknown): DataError {
  return new DataError({
    message:
      `No data table is linked to alias "${alias}" in this App's data policy. ` +
      `Link an existing table with alias "${alias}" in App settings → Data.`,
    status: 503,
    code: 'EXTERNAL_COLLECTION_UNBOUND',
    execution: 'notStarted',
    details: { alias },
    cause,
  });
}

/** 503 for a read declaration that no linked table answers yet (ensure status `unbound`). */
export function collectionUnboundError(alias: string, access: string): DataError {
  return new DataError({
    message:
      `No data table is linked to "${alias}" (declared access: "${access}"). ` +
      'Ask the user to link an existing table in App settings → Data; the client checks again every 30 s.',
    status: 503,
    code: 'COLLECTION_UNBOUND',
    execution: 'notStarted',
    details: { alias, access },
  });
}

/** Local 403: a read declaration's handle never sends writes, locks or sample writes. */
export function collectionReadOnlyError(alias: string): DataError {
  return new DataError({
    message: `Collection "${alias}" is declared access: "read"; it cannot be written. Nothing was sent.`,
    status: 403,
    code: 'COLLECTION_READ_ONLY',
    execution: 'notStarted',
    details: { alias },
  });
}

/** The deployed server owns quota values; older servers can retain lower limits. */
const QUOTA_HINTS: Record<string, string> = {
  collections: 'This App reached its active collection quota. Archive unused ones through the tier0 MCP.',
  indexes: "This App reached its index quota. Keep only unique and TTL declarations (query indexes are platform-managed), then apply that with schema:replace through the tier0 MCP.",
  archivedCollections:
    'This App reached its archived collection quota. Restore one, or ask a workspace admin to clean up archived collections.',
};

/** SDK transport failures: no UNS answer to map, so the data layer names them. */
const TRANSPORT_FAILURES: Record<string, { code: string; status: number; message: string }> = {
  UNS_V2_TRANSPORT_TIMEOUT: { code: 'DATA_TIMEOUT', status: 503, message: 'UNS did not answer in time' },
  UNS_V2_TRANSPORT_ERROR: { code: 'DATA_UNREACHABLE', status: 503, message: 'Cannot reach the Tier0 data service' },
  // The business request was aborted while the call was in flight (499: client closed request).
  UNS_V2_TRANSPORT_ABORTED: { code: 'DATA_ABORTED', status: 499, message: 'The data call was aborted' },
  UNS_V2_PROTOCOL_ERROR: { code: 'DATA_BAD_RESPONSE', status: 502, message: 'UNS answered with an invalid response' },
};

function codeHint(code: string, details: Record<string, unknown>): string | undefined {
  if (code === 'APP_QUOTA_EXCEEDED') {
    const resource = typeof details.resource === 'string' ? details.resource : '';
    const hint = QUOTA_HINTS[resource] ?? 'This App reached a collection/index quota. Remove unused collections or indexes through the tier0 MCP.';
    return typeof details.limit === 'number' && Number.isSafeInteger(details.limit) && details.limit > 0
      ? `${hint} Server limit: ${details.limit}.` : hint;
  }
  return CODE_HINTS[code];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Translates a failed UNS call of the SDK client after `attempts` requests, sent with `idempotencyKey`. */
export function toDataError(error: UnsV2Error, attempts = 1, idempotencyKey?: string): DataError {
  const common = {
    upstreamStatus: error.status,
    requestId: error.requestId,
    opId: error.opId,
    execution: error.execution,
    retry: error.retry,
    attempts,
    idempotencyKey,
    cause: error,
  };
  const unknown = error.outcomeUnknown ? '; the write outcome is unknown' : '';
  // An ingress or load balancer answers 502/503/504 without the UNS envelope during
  // rolling releases and pod restarts, like any unavailable upstream. UNS v2 routes
  // answer every other error with the envelope (401/403/429 included), so other
  // unenveloped responses stay DATA_BAD_RESPONSE.
  if (error.code === 'UNS_V2_PROTOCOL_ERROR' && (error.status === 502 || error.status === 503 || error.status === 504)) {
    return new DataError({
      ...common,
      message: `The Tier0 data gateway answered ${error.operation} with HTTP ${error.status}${unknown}.`,
      status: 503,
      code: `HTTP_${error.status}`,
    });
  }
  const transport = TRANSPORT_FAILURES[error.code];
  if (transport) {
    return new DataError({ ...common, message: `${transport.message} (${error.operation})${unknown}.`, status: transport.status, code: transport.code });
  }

  const httpStatus = error.status ?? 0;
  const data: Record<string, unknown> = isObject(error.data) ? error.data : {};
  // Only `data.reason` is a code; `error.reason` repeats the message text.
  const reason = typeof data.reason === 'string' ? data.reason : undefined;
  if (reason && PROMOTED_REASONS.has(reason) && CODE_SHAPE.test(reason)) {
    // The face / shared-table reason is the actionable code; keep UNS's own code beside it.
    const hint = CODE_HINTS[reason];
    return new DataError({
      ...common,
      message: `${error.message} (${reason})${hint ? ` ${hint}` : ''}`,
      status: appStatus(httpStatus, reason),
      code: reason,
      reason,
      upstreamStatus: httpStatus,
      details: { ...data, upstreamCode: error.code },
    });
  }
  const code = error.code;
  const msg = error.message;
  const hint = codeHint(code, data) ?? error.repair;
  let message = `${msg} (${code})`;
  if (reason === ACCESS_REASONS.permissionMissing) {
    message =
      data.missingPermission === 'uns.delete'
        ? `Deleting records requires the App key to hold uns.delete, and this App's key does not (${code}). ` +
          'Model removal as a status change such as `archived`, or ask a workspace admin to grant uns.delete.'
        : `The App key lacks ${typeof data.missingPermission === 'string' ? data.missingPermission : 'a permission'} for this operation (${code}); ask a workspace admin.`;
  } else if (reason === ACCESS_REASONS.notGranted) {
    message =
      `${message} This App's grant does not cover the collection or operation (see collectionId/permission). ` +
      'Grant this App the access it needs: the built-in Builder can add it with appDataPolicyGet/appDataPolicyUpdate, ' +
      'or someone with App data management access can add it in App settings → Data.';
  } else if (reason === ACCESS_REASONS.notFound) {
    message = `${message} The collection was archived or deleted; the data layer ensures the declared collections again.`;
  } else if (httpStatus === 401) {
    message = `Tier0 rejected the App's key for ${error.operation} (${code}). The platform provides this key to the App's process; do not supply or replace it.`;
  } else if (hint) {
    message = `${message} ${hint}`;
  }

  return new DataError({ ...common, message, status: appStatus(httpStatus, code), code, reason, upstreamStatus: httpStatus, details: data });
}
