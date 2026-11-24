import { StreamTransport, StreamTransportError, DEFAULT_STREAM_TRANSPORT_TIMEOUT_MS, type StreamTransportConfig } from './transport.js';
import type { components } from './contract.generated.js';
import { getEnvVar } from '../runtime-env.js';
/** Public request contracts do not expose runtime bindings. */
export type StreamJSON = null | boolean | number | string | StreamJSON[] | { [key: string]: StreamJSON };

export interface PublicStreamRequest extends Omit<components['schemas']['PublicStreamRequest'], 'inputSchema' | 'outputSchema' | 'sideEffect' | 'idempotency'> {
  code: string;
  name: string;
  description: string;
  contractVersion: string;
  inputSchema: Record<string, StreamJSON>;
  outputSchema: Record<string, StreamJSON>;
  /** Legacy explicit contract metadata; omitted together for ordinary requests. */
  sideEffect?: 'read' | 'write';
  idempotency?: 'none' | 'optional' | 'required';
  timeoutMs: number;
  status: string;
}

type WireDiscovery = components['schemas']['StreamRequestDiscoverReq'];
export interface StreamRequestDiscoverOptions extends WireDiscovery {
  page?: number;
  size?: number;
  search?: string;
}

export interface StreamRequestDiscoverResponse {
  total: number;
  list: PublicStreamRequest[];
}

/** HTTP transport settings do not override server execution semantics. */
export interface StreamRequestTransportConfig extends StreamTransportConfig {}

export const DEFAULT_STREAM_REQUEST_TRANSPORT_TIMEOUT_MS = DEFAULT_STREAM_TRANSPORT_TIMEOUT_MS;

export interface StreamRequestInvokeOptions {
  /** Optional transport deduplication key for the same invocation, at most 128 UTF-8 bytes. Legacy contracts may require it. Never generated or retried by the SDK. */
  idempotencyKey?: string;
}

export interface StreamRequestInvokeResponse<Result = StreamJSON> extends Omit<components['schemas']['StreamRequestInvokeResp'], 'result' | 'status'> {
  code: string;
  contractVersion: string;
  result: Result;
  runID: string;
  /** Persisted request ledger success; all other states reject conservatively. */
  status: 'completed';
  /** True only when the server explicitly reports an idempotent replay. */
  replayed: boolean;
}

export interface StreamRequestErrorInfo {
  /** HTTP status, absent when no HTTP response was received. */
  status?: number;
  /** Gateway string errorCode, or an SDK-local STREAM_REQUEST_* transport/protocol code. */
  errorCode: string;
  runID?: string;
  contractVersion?: string;
  runStatus?: string;
  replayed?: boolean;
  /** Present when the SDK knows the request was not dispatched. */
  execution?: 'notStarted';
}

/** No StreamRequest error is automatically retried, including authentication failures. */
export class StreamRequestError extends Error {
  readonly status?: number;
  readonly errorCode: string;
  readonly runID?: string;
  readonly contractVersion?: string;
  readonly runStatus?: string;
  readonly replayed?: boolean;
  readonly execution?: 'notStarted';
  readonly retryable = false;
  readonly outcomeUnknown: boolean = false;

  constructor(message: string, info: StreamRequestErrorInfo) {
    super(message);
    this.name = 'StreamRequestError';
    this.status = info.status;
    this.errorCode = info.errorCode;
    this.runID = info.runID;
    this.contractVersion = info.contractVersion;
    this.runStatus = info.runStatus;
    this.replayed = info.replayed;
    this.execution = info.execution;
  }
}

/** Execution may have happened. Reconcile run information; any deliberate replay must reuse the same key. */
export class StreamRequestResultUnknownError extends StreamRequestError {
  readonly outcomeUnknown = true;

  constructor(info: StreamRequestErrorInfo) {
    super('StreamRequest result is unknown; execution may have occurred. Do not automatically retry.', info);
    this.name = 'StreamRequestResultUnknownError';
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function keys(value: unknown, allowed: string[]): void {
  if (!record(value) || Reflect.ownKeys(value).some(key => typeof key !== 'string' || !allowed.includes(key))) {
    throw new TypeError('Tier0 SDK: unsupported StreamRequest option.');
  }
}

function json(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || seen.has(value)) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    return false;
  }
  seen.add(value);
  const valid = (Array.isArray(value) ? Array.from(value) : Object.values(value)).every(item => json(item, seen));
  seen.delete(value);
  return valid;
}

function definition(value: unknown): value is PublicStreamRequest {
  if (!record(value)) return false;
  const legacyPolicy = value.sideEffect === undefined && value.idempotency === undefined ||
    ['read', 'write'].includes(value.sideEffect as string) &&
    ['none', 'optional', 'required'].includes(value.idempotency as string);
  return ['code', 'name', 'description', 'contractVersion', 'status'].every(key => typeof value[key] === 'string') &&
    value.code !== '' && value.contractVersion !== '' && record(value.inputSchema) && record(value.outputSchema) &&
    legacyPolicy &&
    typeof value.timeoutMs === 'number' && Number.isSafeInteger(value.timeoutMs) && value.timeoutMs > 0;
}

function runInfo(value: unknown): Partial<StreamRequestErrorInfo> {
  if (!record(value)) return {};
  return {
    runID: typeof value.runID === 'string' ? value.runID : undefined,
    contractVersion: typeof value.contractVersion === 'string' ? value.contractVersion : undefined,
    runStatus: typeof value.status === 'string' ? value.status : undefined,
    replayed: typeof value.replayed === 'boolean' ? value.replayed : undefined,
  };
}

/** Selects a request by published code, or by Stream declaration name and entry ID through the platform map. */
export type StreamRequestSelector =
  | { code: string; stream?: never; entry?: never }
  | { stream: string; entry: string; code?: never };

/** Platform-injected entry-to-code map, `{"v":1,"codes":{"<stream>/<entryId>":"<code>"}}`. Not a secret. */
export const STREAM_REQUEST_CODES_ENV = 'TIER0_STREAM_REQUEST_CODES';

const CODE_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;

function validCode(code: unknown): code is string {
  return typeof code === 'string' && code.length <= 128 && CODE_PATTERN.test(code);
}

function validStreamName(stream: unknown): stream is string {
  return typeof stream === 'string' && stream !== '' && stream.length <= 128 && !stream.includes('/');
}

function validEntry(entry: unknown): entry is string {
  return typeof entry === 'string' && entry !== '' && entry.length <= 128;
}

/** Names only the selector, never the variable's value. */
function unmapped(stream: string, entry: string): StreamRequestError {
  return new StreamRequestError(
    `Tier0 SDK: no StreamRequest code for ${stream}/${entry} in ${STREAM_REQUEST_CODES_ENV}. ` +
      'Deploy the Stream (restart Preview after deploying a development Stream) or check the declaration name and entry ID.',
    { status: 0, errorCode: 'STREAM_REQUEST_ENTRY_UNMAPPED', execution: 'notStarted' },
  );
}

/** Read on every call: the platform can redeploy development Streams while the process runs. */
function mappedCode(stream: string, entry: string): string {
  const raw = getEnvVar(STREAM_REQUEST_CODES_ENV);
  if (typeof raw !== 'string' || raw.trim() === '') throw unmapped(stream, entry);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw unmapped(stream, entry);
  }
  if (!record(parsed) || parsed.v !== 1 || !record(parsed.codes)) throw unmapped(stream, entry);
  const key = `${stream}/${entry}`;
  const code = Object.hasOwn(parsed.codes, key) ? parsed.codes[key] : undefined;
  if (!validCode(code)) throw unmapped(stream, entry);
  return code;
}

export interface StreamRequestHandle<Input = StreamJSON, Result = StreamJSON> {
  describe(): Promise<PublicStreamRequest>;
  /**
   * One POST only. Input is opaque business JSON, including fields named streamId,
   * entryId, deploymentVersion or timeoutMs. Only the server chooses binding/version/timeout.
   * Generic types are caller assertions; the server validates the contract schemas.
   */
  invoke(input: Input, options?: StreamRequestInvokeOptions): Promise<StreamRequestInvokeResponse<Result>>;
}

export class StreamRequestsClient {
  private readonly transport: StreamTransport;

  constructor(transport = new StreamTransport()) {
    this.transport = transport;
  }

  private async post(path: string, body: unknown, invoked: boolean): Promise<{ value: unknown; status: number }> {
    let response: Awaited<ReturnType<StreamTransport['post']>>;
    try {
      response = await this.transport.post(path, body);
    } catch (error) {
      if (!(error instanceof StreamTransportError)) throw error;
      const info: StreamRequestErrorInfo = { status: error.status, errorCode: `STREAM_REQUEST_${error.kind}`,
        ...(error.notStarted ? { execution: 'notStarted' } : {}) };
      if (invoked && !error.notStarted) throw new StreamRequestResultUnknownError(info);
      const message = error.kind === 'TRANSPORT_TIMEOUT' ? 'StreamRequest HTTP transport deadline exceeded.' :
        error.kind === 'PROTOCOL_ERROR' ? 'Invalid StreamRequest response.' : 'StreamRequest transport failed.';
      throw new StreamRequestError(message, info);
    }
    const { value, status, ok } = response;
    if (!ok) {
      const error = record(value) ? value : {};
      const valid = typeof error.errorCode === 'string' && typeof error.message === 'string';
      const info: StreamRequestErrorInfo = {
        ...runInfo(value), status,
        errorCode: valid ? error.errorCode as string : 'STREAM_REQUEST_PROTOCOL_ERROR',
      };
      if (info.errorCode === 'STREAM_REQUEST_RESULT_UNKNOWN' || (invoked && !valid)) {
        throw new StreamRequestResultUnknownError(info);
      }
      throw new StreamRequestError(valid ? error.message as string : 'Invalid StreamRequest error response.', info);
    }
    return { value, status };
  }

  /** Discover visible contracts; defaults and authorization are resolved by the server. */
  async discover(options: StreamRequestDiscoverOptions = {}): Promise<StreamRequestDiscoverResponse> {
    keys(options, ['page', 'size', 'search']);
    if ((options.page !== undefined && (!Number.isSafeInteger(options.page) || options.page < 1)) ||
        (options.size !== undefined && (!Number.isSafeInteger(options.size) || options.size < 1 || options.size > 200)) ||
        (options.search !== undefined && typeof options.search !== 'string')) {
      throw new TypeError('Tier0 SDK: invalid StreamRequest discovery options.');
    }
    const { value, status } = await this.post('/openapi/v2/stream-requests/discover', options, false);
    if (!record(value) || !Number.isSafeInteger(value.total) || (value.total as number) < 0 ||
        !Array.isArray(value.list) || !value.list.every(definition)) {
      throw new StreamRequestError('Invalid StreamRequest discovery response.', { status, errorCode: 'STREAM_REQUEST_PROTOCOL_ERROR' });
    }
    return value as unknown as StreamRequestDiscoverResponse;
  }

  /**
   * `{ code }` selects a request by its published code. `{ stream, entry }` looks the code up in the
   * platform-injected `TIER0_STREAM_REQUEST_CODES` map on every describe/invoke (never cached), so an
   * App names its own Stream declaration and entry instead of an environment-specific code. The map
   * exists only in the App server's environment; elsewhere every call rejects with
   * `STREAM_REQUEST_ENTRY_UNMAPPED` before any request is sent.
   */
  use<Input = StreamJSON, Result = StreamJSON>(selector: StreamRequestSelector): StreamRequestHandle<Input, Result> {
    if (record(selector) && Object.hasOwn(selector, 'code')) {
      keys(selector, ['code']);
      const code = (selector as { code: unknown }).code;
      if (!validCode(code)) {
        throw new TypeError('Tier0 SDK: invalid StreamRequest code.');
      }
      return this.handle(() => code);
    }
    keys(selector, ['stream', 'entry']);
    const { stream, entry } = selector as { stream: unknown; entry: unknown };
    if (!validStreamName(stream) || !validEntry(entry)) {
      throw new TypeError('Tier0 SDK: invalid StreamRequest stream entry.');
    }
    return this.handle(() => mappedCode(stream, entry));
  }

  private handle<Input, Result>(resolve: () => string): StreamRequestHandle<Input, Result> {
    const target = () => {
      const code = resolve();
      return { code, path: `/openapi/v2/stream-requests/${encodeURIComponent(code)}` };
    };
    return {
      describe: async () => {
        const { code, path } = target();
        const { value, status } = await this.post(`${path}/describe`, {}, false);
        if (!definition(value) || value.code !== code) {
          throw new StreamRequestError('Invalid StreamRequest description.', { status, errorCode: 'STREAM_REQUEST_PROTOCOL_ERROR' });
        }
        return value;
      },
      invoke: async (input, options = {}) => {
        keys(options, ['idempotencyKey']);
        const key = options.idempotencyKey;
        if (key !== undefined && (typeof key !== 'string' || !key || key.trim() !== key || new TextEncoder().encode(key).length > 128)) {
          throw new TypeError('Tier0 SDK: invalid StreamRequest idempotency key.');
        }
        if (!json(input)) throw new TypeError('Tier0 SDK: StreamRequest input must be JSON.');
        const { code, path } = target();
        const { value, status } = await this.post(`${path}/invoke`, {
          input, ...(key === undefined ? {} : { idempotencyKey: key }),
        }, true);
        if (!record(value) || value.code !== code || typeof value.contractVersion !== 'string' || !value.contractVersion ||
            !Object.prototype.hasOwnProperty.call(value, 'result') || typeof value.runID !== 'string' || !value.runID ||
            value.status !== 'completed' ||
            typeof value.replayed !== 'boolean') {
          throw new StreamRequestResultUnknownError({ ...runInfo(value), status, errorCode: 'STREAM_REQUEST_PROTOCOL_ERROR' });
        }
        return value as unknown as StreamRequestInvokeResponse<Result>;
      },
    };
  }
}
