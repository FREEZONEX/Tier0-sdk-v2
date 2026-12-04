/**
 * Mongo-driver-style collection handle over the UNS record operations
 * (`recordFind`, `recordBulkWrite`, ...).
 *
 * Stored records `{ id, data, revision, createdAt, updatedAt }` are exposed as
 * flat documents `{ _id, ...data, _meta: { revision, createdAt, updatedAt } }`;
 * filters, sorts and projections use the same paths (`status`,
 * `customer.id`, `_id`, `_meta.updatedAt`).
 */
import type { UnsV2OperationName } from '../uns-v2/generated.js';
import type { CallOptions, DataCall } from './call.js';
import { collectionLabel, isCollectionDefinition, isReadOnlyDefinition, type CollectionTarget, type RecordMeta } from './define.js';
import { collectionReadOnlyError, DataError } from './error.js';
import { validateDocument, validateUpdate } from './schema.js';
import { toSortPairs, type Filter, type Sort, type SortPairs } from './sort.js';

/** Find/distinct page limit and the default aggregate page size. */
export const MAX_PAGE_SIZE = 200;

// Keep the backend's one-row continuation probe (size + 1) exactly representable.
const MAX_AGGREGATE_PAGE_SIZE = Number.MAX_SAFE_INTEGER - 1;

/**
 * Collection bulk operations commit at most 200 items in one atomic batch
 * (insertMany and bulkWrite). Explicit data.transact negotiates its own limit.
 */
export const MAX_ATOMIC_ITEMS = 200;

export type WithMeta<T> = T & { _id: string; _meta: RecordMeta };
/** A projection may omit business fields at any depth; array and tuple containers retain their shape. */
export type DeepPartial<T> = T extends readonly unknown[]
  ? { [K in keyof T]: DeepPartial<T[K]> }
  : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;
export type Projection = Record<string, 0 | 1 | boolean>;
export type Update = Record<string, unknown>;

export interface UnsRecord {
  id: string;
  data: Record<string, unknown>;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

interface PageInfo {
  hasMore: boolean;
  nextCursor?: string | null;
  nextPage?: number | null;
}

/** Position of the next page: an opaque cursor or a 1-based offset page number. */
type PageToken = string | number;

interface Page<T> {
  items: T[];
  /** Token of the following page; null when this was the last one. */
  next: PageToken | null;
}

interface WriteResult {
  matchedCount?: number;
  modifiedCount?: number;
  deletedCount?: number;
  insertedCount?: number;
  upsertedId?: string | null;
  insertedIds?: Record<string, string>;
  upsertedIds?: Record<string, string>;
  upsertedCount?: number;
  writeErrors?: unknown[];
  hasMore?: boolean;
}

/** A page of `updateMany` / `deleteMany`, the only writes that continue with `resumeAfter`. */
interface ManyPage extends WriteResult {
  resumeAfter?: string | null;
}

/** Runtime services a collection handle needs from its client. */
export interface CollectionRuntime {
  call: DataCall;
  /** Resolve an existing ID directly, an external alias via appContext, or ensure a declared collection. */
  resolve(target: CollectionTarget | string): Promise<string>;
  /** Normalize and validate a collection target or declared alias. */
  lookup(target: CollectionTarget | string): CollectionTarget;
  /** Runs a call, re-ensuring or refreshing external bindings and retrying once when a collection ID went stale. */
  recover<R>(fn: () => Promise<R>, options: { collections: readonly CollectionTarget[]; retry?: boolean }): Promise<R>;
  /** Abort signal of the request being served. */
  signal(): AbortSignal | undefined;
  /** Fresh declared-index state for the exact collection ID about to be written. */
  assertIndexesReady(target: CollectionTarget, collectionId: string): Promise<void>;
}

function isBranchPipelines(value: unknown): value is Record<string, unknown>[][] {
  return Array.isArray(value) && value.every(branch => Array.isArray(branch) && branch.every(
    stage => stage !== null && typeof stage === 'object' && !Array.isArray(stage),
  ));
}

/** Recursively extracts foreign collection targets, including inside `$branch` pipelines. */
export function extractPipelineTargets(pipeline: readonly Record<string, unknown>[]): (CollectionTarget | string)[] {
  const targets: (CollectionTarget | string)[] = [];
  for (const stage of pipeline) {
    if (isBranchPipelines(stage.$branch)) {
      for (const branch of stage.$branch) targets.push(...extractPipelineTargets(branch));
    }
    for (const operator of ['$lookup', '$unionWith']) {
      const config = stage[operator];
      if (!config || typeof config !== 'object') continue;
      const { from, pipeline: inner } = config as Record<string, unknown>;
      if (from !== undefined) targets.push(from as CollectionTarget | string);
      if (Array.isArray(inner)) targets.push(...extractPipelineTargets(inner as Record<string, unknown>[]));
    }
  }
  return targets;
}

/** Rejects batches UNS would refuse, before anything is sent. */
export function assertAtomicBatch(operation: string, count: number) {
  if (count > MAX_ATOMIC_ITEMS) {
    throw new DataError({
      message:
        `${operation} commits at most ${MAX_ATOMIC_ITEMS} items atomically; got ${count}. ` +
        `Split the input into chunks of ${MAX_ATOMIC_ITEMS} (each chunk commits on its own; give each chunk a stable ` +
        'idempotencyKey or fixed _ids so a retry is safe), or keep all-or-nothing work within one batch.',
      status: 400,
      code: 'BATCH_LIMIT_EXCEEDED',
    });
  }
}

export function toDoc<T>(record: UnsRecord): WithMeta<T> {
  return {
    ...(record.data as T),
    _id: record.id,
    _meta: { revision: record.revision, createdAt: record.createdAt, updatedAt: record.updatedAt },
  };
}

/**
 * Async-iterable result set. Pages default to 200 items; the page source
 * decides the maximum size and whether continuation uses a cursor or offset.
 */
export class Cursor<T> implements AsyncIterable<T> {
  private sortSpec?: Sort;
  private limitCount?: number;
  private batchCount = MAX_PAGE_SIZE;
  private projection?: Projection;
  private started = false;

  constructor(
    private readonly fetchPage: (state: {
      token: PageToken | null;
      size: number;
      sort?: SortPairs;
      projection?: Projection;
    }) => Promise<Page<T>>,
    options: { sort?: Sort; limit?: number; projection?: Projection } = {},
    private readonly maxBatchSize = MAX_PAGE_SIZE,
  ) {
    this.sortSpec = options.sort;
    this.limitCount = options.limit;
    this.projection = options.projection;
  }

  private assertNotStarted() {
    if (this.started) throw new Error('Cursor options must be set before iteration starts.');
  }

  sort(sort: Sort): this {
    this.assertNotStarted();
    this.sortSpec = sort;
    return this;
  }

  /** Total number of documents to return, independent of the per-request batch size. */
  limit(count: number): this {
    this.assertNotStarted();
    this.limitCount = count;
    return this;
  }

  /** Documents per network request, independent of limit(). Set before iteration. */
  batchSize(count: number): this {
    this.assertNotStarted();
    if (!Number.isSafeInteger(count) || count < 1 || count > this.maxBatchSize) {
      throw new RangeError(`batchSize must be an integer from 1 to ${this.maxBatchSize}.`);
    }
    this.batchCount = count;
    return this;
  }

  project(projection: Projection): this {
    this.assertNotStarted();
    this.projection = projection;
    return this;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    this.started = true;
    const sort = toSortPairs(this.sortSpec);
    let remaining = this.limitCount ?? Number.POSITIVE_INFINITY;
    // One page size for the whole iteration: offset pages are only stable when it never changes.
    const size = Math.min(this.batchCount, remaining);
    let token: PageToken | null = null;
    while (remaining > 0) {
      const page = await this.fetchPage({ token, size, sort, projection: this.projection });
      for (const item of page.items.slice(0, remaining)) yield item;
      remaining -= page.items.length;
      if (page.next === null || page.items.length === 0) return;
      token = page.next;
    }
  }

  async toArray(): Promise<T[]> {
    const out: T[] = [];
    for await (const item of this) out.push(item);
    return out;
  }
}

/** Pipelines made only of `$match` / `$sort` page by cursor; UNS requires offset paging for any other stage. */
function isDirectPipeline(stages: readonly Record<string, unknown>[]): boolean {
  return stages.every((stage) => Object.keys(stage).every((key) => key === '$match' || key === '$sort'));
}

function assertAggregatePage(page: number, size: number): void {
  if (!Number.isSafeInteger(page) || page < 1) throw new RangeError('aggregatePage page must be a positive safe integer.');
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_AGGREGATE_PAGE_SIZE) {
    throw new RangeError(`aggregatePage pageSize must be an integer from 1 to ${MAX_AGGREGATE_PAGE_SIZE}.`);
  }
  if (!Number.isSafeInteger((page - 1) * size)) throw new RangeError('aggregatePage offset must be a safe integer.');
}

export interface FindOptions {
  sort?: Sort;
  limit?: number;
  projection?: Projection;
}

export interface FindCursorPageOptions<P extends Projection | undefined = Projection | undefined> {
  sort?: Sort;
  projection?: P;
  /** The previous page's opaque token. Omit it or pass null to start. */
  cursor?: string | null;
  /** 1–200, defaults to 20. */
  pageSize?: number;
}

export interface FindPageOptions {
  sort?: Sort;
  /** 1-based page number. */
  page?: number;
  /** At most 200. */
  pageSize?: number;
  projection?: Projection;
  /** Count matches up to this many (1–100000); UNS defaults to 10000. */
  maxCount?: number;
}

/** One explicit offset page; keep pageSize fixed while continuing the same query. */
export interface AggregatePageOptions {
  /** 1-based positive safe integer; the resulting offset must also be safe. */
  page?: number;
  /** Defaults to 200; positive safe integer with an exactly representable size + 1. */
  pageSize?: number;
}

export interface AggregatePage<R> {
  items: R[];
  pageInfo: Required<PageInfo> & {
    mode: 'offset';
    snapshotScope: 'thisRequestOnly';
  };
}

/** A match count UNS stopped at its limit: `capped` means "at least `count`". */
export interface CappedCount {
  count: number;
  capped: boolean;
}

/** Zero means no fixed ID-count limit; response and request budgets still apply. */
export const MAX_GET_IDS = 0;

function uniqueReadIds(ids: readonly string[]): string[] {
  if (!Array.isArray(ids) || ids.length === 0 || ids.some(id => typeof id !== 'string' || id.length === 0)) {
    throw new TypeError('get requires a nonempty array of nonempty string IDs.');
  }
  return [...new Set(ids)];
}

export interface FoundPage<T> {
  items: WithMeta<T>[];
  total: CappedCount;
  page: number;
  pageSize: number;
}

export interface FoundCursorPage<T> {
  items: WithMeta<T>[];
  pageInfo: {
    hasMore: boolean;
    nextCursor: string | null;
  };
}

type CursorPageDocument<T, P> = P extends undefined ? T : DeepPartial<T>;

interface RecordFindResult {
  items: UnsRecord[];
  pageInfo: PageInfo;
}

export interface ValueCount {
  value: unknown;
  count: number;
}

interface RecordGetResult {
  items: UnsRecord[];
  missing: string[];
}

/** One read of `data.queryBatch`, built by `collection.query.*`. */
export interface BatchQuery<R> {
  readonly collection: CollectionTarget;
  /** Additional collection targets referenced inside an aggregate pipeline (`$lookup.from`, `$unionWith.from`). */
  readonly references?: readonly (CollectionTarget | string)[];
  /** A continuation token must not be replayed after a collection ID changes. */
  readonly continuesCursor?: boolean;
  /** The batch item without `id` and `collectionId`; resolves `$lookup` targets. */
  prepare(): Promise<Record<string, unknown>>;
  /** The item's result as the builder's caller sees it. */
  parse(data: unknown): R;
}

export interface CollectionQueries<T> {
  /** First page (≤200, default 20); `maxCount` adds the capped total of all matches. */
  find(filter?: Filter, options?: { sort?: Sort; limit?: number; projection?: Projection; maxCount?: number }):
    BatchQuery<{ items: WithMeta<T>[]; hasMore: boolean; total?: CappedCount }>;
  /** Like `collection.findCursorPage`. */
  findCursorPage<P extends Projection | undefined = undefined>(filter?: Filter, options?: FindCursorPageOptions<P>):
    BatchQuery<FoundCursorPage<CursorPageDocument<T, P>>>;
  /** Like `collection.findPage`. */
  findPage(filter?: Filter, options?: FindPageOptions): BatchQuery<FoundPage<T>>;
  count(filter?: Filter, options?: { maxCount?: number }): BatchQuery<CappedCount>;
  /** The 200 most frequent values. */
  countBy(field: string, filter?: Filter): BatchQuery<ValueCount[]>;
  /** The first 200 distinct values. */
  distinct(field: string, filter?: Filter): BatchQuery<unknown[]>;
  /** The first 200 output rows. */
  aggregate<R = Record<string, unknown>>(pipeline: Record<string, unknown>[]): BatchQuery<R[]>;
  /** One offset page with continuation metadata; never fetches additional pages automatically. */
  aggregatePage<R = Record<string, unknown>>(pipeline: Record<string, unknown>[], options?: AggregatePageOptions): BatchQuery<AggregatePage<R>>;
  /** Nonempty IDs read in one request, as `collection.get`. */
  get(ids: readonly string[], options?: { projection?: Projection }): BatchQuery<{ items: WithMeta<T>[]; missing: string[] }>;
}

export interface UpdateOptions {
  upsert?: boolean;
  /** Reject the write with VERSION_CONFLICT unless the record is at this revision. */
  expectedRevision?: number;
  sort?: Sort;
  arrayFilters?: Record<string, unknown>[];
  idempotencyKey?: string;
}

export interface UpdateManyAtomicOptions {
  arrayFilters?: Record<string, unknown>[];
  idempotencyKey?: string;
  /** Validate the complete range in one transaction, then roll it back. */
  dryRun?: boolean;
  /** Fresh index preflight before submission and after collection recovery. Declared collections only. */
  requireIndexesReady?: boolean;
}

export interface UpdateManyAtomicResult {
  matchedCount: number;
  modifiedCount: number;
  /** Database transaction start time, in Unix milliseconds; retained on receipt replay. */
  transactionTime: number;
  replayed: boolean;
  dryRun: boolean;
}

export interface FindOneAndOptions extends UpdateOptions {
  returnDocument?: 'before' | 'after';
  projection?: Projection;
}

export type InsertOneOptions = { idempotencyKey?: string } & (
  | { returnDocument?: 'none'; projection?: never }
  | { returnDocument: 'after'; projection?: Projection }
);

export type BulkOperation =
  | { insertOne: { document: Record<string, unknown> } }
  | { updateOne: { filter: Filter; update: Update; upsert?: boolean; sort?: Sort } }
  | { replaceOne: { filter: Filter; replacement: Record<string, unknown>; upsert?: boolean; sort?: Sort } }
  | { deleteOne: { filter: Filter; sort?: Sort } };

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

function filterOrNothing(filter: Filter): Filter | undefined {
  return Object.keys(filter).length > 0 ? filter : undefined;
}

function findCursorRequest(filter: Filter, options: FindCursorPageOptions) {
  const { sort, projection, pageSize = 20, cursor } = options;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new RangeError(`findCursorPage pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}.`);
  }
  if (cursor === '') throw new TypeError('findCursorPage cursor must be a nonempty token.');
  return { filter: filterOrNothing(filter), sort: toSortPairs(sort), projection, limit: pageSize, cursor: cursor ?? undefined };
}

function parseFoundCursorPage<T>(result: RecordFindResult): FoundCursorPage<T> {
  const { hasMore, nextCursor } = result.pageInfo;
  return {
    items: result.items.map((record) => toDoc<T>(record)),
    pageInfo: { hasMore, nextCursor: hasMore && nextCursor ? nextCursor : null },
  };
}

/** `recordAggregatePipeline` body of one numbered page with its capped total. */
function pageRequest(filter: Filter, options: FindPageOptions) {
  const page = Math.max(1, Math.trunc(options.page ?? 1));
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(options.pageSize ?? 20)));
  const pipeline: Record<string, unknown>[] = [];
  if (Object.keys(filter).length > 0) pipeline.push({ $match: filter });
  const sort = toSortPairs(options.sort);
  if (sort) pipeline.push({ $sort: sort });
  if (options.projection) pipeline.push({ $project: options.projection });
  const body = { pipeline, page: { mode: 'offset', page, size: pageSize }, count: options.maxCount === undefined ? {} : { max: options.maxCount } };
  return { body, page, pageSize };
}

function countByPipeline(field: string, filter: Filter): Record<string, unknown>[] {
  const pipeline: Record<string, unknown>[] = [];
  if (Object.keys(filter).length > 0) pipeline.push({ $match: filter });
  // `_id` breaks ties, so offset pages of equal counts neither repeat nor skip a group.
  pipeline.push({ $group: { _id: `$${field}`, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } });
  return pipeline;
}

const toValueCount = (row: { _id: unknown; count: number }): ValueCount => ({ value: row._id ?? null, count: row.count });

function idsInOrder(ids: Record<string, string> | undefined): string[] {
  return Object.entries(ids ?? {})
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([, id]) => id);
}

/**
 * Atomic batches pass no `committed` counts: their write errors rolled the
 * whole batch back. Non-atomic runs pass their cumulative counts; `details`
 * then has the shape `partialWrite` uses.
 */
export function assertNoWriteErrors(result: ManyPage, operation: string, committed?: Record<string, number>) {
  if (result.writeErrors && result.writeErrors.length > 0) {
    const counts = Object.entries(committed ?? {}).map(([name, value]) => `${name}=${value}`).join(', ');
    const changed = committed !== undefined && Object.values(committed).some((value) => value > 0);
    throw new DataError({
      message: `${operation} stopped on ${result.writeErrors.length} write error(s)${counts ? `; already committed: ${counts}` : ''}.`,
      status: 409,
      code: 'WRITE_ERRORS',
      execution: changed ? 'committed' : 'rolledBack',
      attempts: 1,
      details: committed
        ? { ...committed, status: changed ? 'partiallyCommitted' : 'failed', hasMore: Boolean(result.hasMore), resumeAfter: result.resumeAfter ?? null, writeErrors: result.writeErrors }
        : { writeErrors: result.writeErrors },
    });
  }
}

/**
 * A non-atomic run failed after some writes committed: on an earlier page, or
 * within the failed page (UNS then answers `execution: "committed"` with the
 * page's partial result as `data`). Like UNS, the error keeps its code and is
 * `committed` with `retry.safe: false`; `details` is the cumulative result
 * of the whole call in the shape of a success (`matchedCount` …, `status:
 * "partiallyCommitted"`, `hasMore`, `resumeAfter`). Continue by passing
 * `resumeAfter` back; repeating the call would apply `$inc` / `$push` twice.
 */
function partialWrite(operation: string, totals: Record<string, number>, resumeAfter: string | undefined, cause: DataError): DataError {
  const counts = Object.entries(totals).map(([name, value]) => `${name}=${value}`).join(', ');
  const writeErrors = Array.isArray(cause.details.writeErrors) ? { writeErrors: cause.details.writeErrors } : {};
  return new DataError({
    message:
      `${operation} committed ${counts} and then failed: ${cause.message} ` +
      (resumeAfter
        ? `Continue with { resumeAfter: details.resumeAfter }${cause.outcomeUnknown ? ' after checking the failed page, whose outcome is unknown' : ''}; do not repeat the whole call.`
        : 'Read back what changed before writing again; do not repeat the whole call.'),
    status: cause.status,
    code: cause.code,
    reason: cause.reason,
    upstreamStatus: cause.upstreamStatus,
    requestId: cause.requestId,
    // Earlier writes took effect; the failed page too, perhaps, when its outcome is unknown.
    execution: cause.outcomeUnknown ? 'unknown' : 'committed',
    retry: { safe: false },
    attempts: cause.attempts,
    details: { ...totals, status: 'partiallyCommitted', hasMore: true, resumeAfter: resumeAfter ?? null, ...writeErrors },
    cause,
  });
}

export class Collection<T extends object = Record<string, unknown>, TInput extends object = T> {
  constructor(
    readonly definition: CollectionTarget,
    private readonly runtime: CollectionRuntime,
  ) {}

  get alias(): string {
    return collectionLabel(this.definition);
  }

  /** Read declarations (`access: 'read'`) refuse every write locally; nothing is sent. */
  private assertWritable(): void {
    if (isReadOnlyDefinition(this.definition)) throw collectionReadOnlyError(collectionLabel(this.definition));
  }

  /**
   * One call with stale-ID recovery. A call continuing a cursor or
   * resumeAfter token of the old collection is not retried: the token means
   * nothing to a recreated collection.
   */
  private post<R>(operation: UnsV2OperationName, body: Record<string, unknown>, options: CallOptions = {}): Promise<R> {
    const page = body.page as { cursor?: unknown } | undefined;
    const continues = typeof body.cursor === 'string' || typeof body.resumeAfter === 'string' || typeof page?.cursor === 'string';
    return this.runtime.recover(() => this.send<R>(operation, body, options), { collections: [this.definition], retry: !continues });
  }

  private async send<R>(operation: UnsV2OperationName, body: Record<string, unknown>, options: CallOptions = {}): Promise<R> {
    const collectionId = await this.runtime.resolve(this.definition);
    return this.runtime.call<R>(operation, { collectionId, ...compact(body) }, {
      signal: this.runtime.signal(),
      ...options,
    });
  }

  /* ---------------------------------- reads --------------------------------- */

  find(filter: Filter = {}, options: FindOptions = {}): Cursor<WithMeta<T>> {
    return new Cursor<WithMeta<T>>(async ({ token, size, sort, projection }) => {
      const result = await this.post<RecordFindResult>('recordFind', {
        filter: filterOrNothing(filter),
        sort,
        projection,
        limit: size,
        cursor: typeof token === 'string' ? token : undefined,
      });
      const { items, pageInfo } = parseFoundCursorPage<T>(result);
      return { items, next: pageInfo.nextCursor };
    }, options);
  }

  /**
   * One keyset page, without a total or automatic follow-up. Keep the filter
   * and sort fixed when passing the previous page's nextCursor.
   */
  async findCursorPage<P extends Projection | undefined = undefined>(
    filter: Filter = {}, options: FindCursorPageOptions<P> = {},
  ): Promise<FoundCursorPage<CursorPageDocument<T, P>>> {
    const result = await this.post<RecordFindResult>('recordFind', findCursorRequest(filter, options));
    return parseFoundCursorPage<CursorPageDocument<T, P>>(result);
  }

  async findOne(filter: Filter = {}, options: Omit<FindOptions, 'limit'> = {}): Promise<WithMeta<T> | null> {
    const [first] = await this.find(filter, { ...options, limit: 1 }).toArray();
    return first ?? null;
  }

  /**
   * Records by ID, in the order asked for (each ID once, at its first
   * position); IDs that do not exist or are deleted are listed in
   * `missing`. All IDs are sent in one request and one snapshot; response
   * size and request time budgets still apply.
   */
  async get(ids: readonly string[], options: { projection?: Projection } = {}): Promise<{ items: WithMeta<T>[]; missing: string[] }> {
    if (Array.isArray(ids) && ids.length === 0) return { items: [], missing: [] };
    const unique = uniqueReadIds(ids);
    const result = await this.post<RecordGetResult>('recordGet', { ids: unique, projection: options.projection });
    return {
      items: result.items.map((record) => toDoc<T>(record)),
      missing: result.missing,
    };
  }

  /**
   * One numbered page plus the total match count, for paged list screens:
   * one `recordAggregatePipeline` offset page whose `count` runs in the same
   * snapshot. Show a capped total as "10000+".
   */
  async findPage(filter: Filter = {}, options: FindPageOptions = {}): Promise<FoundPage<T>> {
    const { body, page, pageSize } = pageRequest(filter, options);
    const result = await this.post<{ items: WithMeta<T>[]; total: CappedCount }>('recordAggregatePipeline', body);
    return { items: result.items, total: result.total, page, pageSize };
  }

  /**
   * Counts matches up to `maxCount` (1–100000, UNS default 100000). A
   * `capped` result means "at least `count`".
   */
  async countDocuments(filter: Filter = {}, options: { maxCount?: number } = {}): Promise<CappedCount> {
    const result = await this.post<CappedCount>('recordCount', { filter: filterOrNothing(filter), maxCount: options.maxCount });
    return { count: result.count, capped: result.capped };
  }

  /**
   * Match counts per value of `field`, largest first: one `$group` pipeline
   * instead of a count per value. Records without the field count under
   * `value: null`.
   */
  async countBy(field: string, filter: Filter = {}): Promise<ValueCount[]> {
    const rows = await this.aggregate<{ _id: unknown; count: number }>(countByPipeline(field, filter)).toArray();
    return rows.map(toValueCount);
  }

  /**
   * Builders for `data.queryBatch`: each describes one read of this
   * collection, run together with the others in one request and one
   * snapshot. Paged reads return at most 200 rows, unlike the cursor
   * methods; `get` sends all requested IDs in that same batch.
   */
  get query(): CollectionQueries<T> {
    const one = <R>(
      op: string,
      build: () => Promise<Record<string, unknown>>,
      parse: (data: never) => R,
      references?: readonly (CollectionTarget | string)[],
    ): BatchQuery<R> => ({
      collection: this.definition,
      ...(references && references.length > 0 ? { references } : {}),
      prepare: async () => ({ op, ...compact(await build()) }),
      parse: parse as (data: unknown) => R,
    });
    return {
      find: (filter = {}, options = {}) =>
        one('find', async () => ({
          filter: filterOrNothing(filter),
          sort: toSortPairs(options.sort),
          projection: options.projection,
          limit: Math.min(MAX_PAGE_SIZE, options.limit ?? 20),
          count: options.maxCount === undefined ? undefined : { max: options.maxCount },
        }), (data: { items: UnsRecord[]; pageInfo: PageInfo; total?: CappedCount }) => ({
          items: data.items.map((record) => toDoc<T>(record)),
          hasMore: data.pageInfo.hasMore,
          ...(data.total ? { total: data.total } : {}),
        })),
      findCursorPage: <P extends Projection | undefined = undefined>(filter: Filter = {}, options: FindCursorPageOptions<P> = {}) => {
        const body = findCursorRequest(filter, options);
        return {
          ...one('find', async () => body, parseFoundCursorPage<CursorPageDocument<T, P>>),
          continuesCursor: body.cursor !== undefined,
        };
      },
      findPage: (filter = {}, options = {}) => {
        const { body, page, pageSize } = pageRequest(filter, options);
        return one('aggregate', async () => body, (data: { items: WithMeta<T>[]; total: CappedCount }) => ({
          items: data.items, total: data.total, page, pageSize,
        }));
      },
      count: (filter = {}, options = {}) =>
        one('count', async () => ({ filter: filterOrNothing(filter), maxCount: options.maxCount }),
          (data: CappedCount) => ({ count: data.count, capped: data.capped })),
      countBy: (field, filter = {}) =>
        one('aggregate', async () => ({
          pipeline: await this.prepareStages(countByPipeline(field, filter)),
          page: { mode: 'offset', page: 1, size: MAX_PAGE_SIZE },
        }), (data: { items: { _id: unknown; count: number }[] }) => data.items.map(toValueCount)),
      distinct: (field, filter = {}) =>
        one('distinct', async () => ({ field, filter: filterOrNothing(filter), page: { mode: 'offset', page: 1, size: MAX_PAGE_SIZE } }),
          (data: { values: unknown[] }) => data.values),
      aggregate: <R = Record<string, unknown>>(pipeline: Record<string, unknown>[]) =>
        one('aggregate', async () => {
          const stages = await this.prepareStages(pipeline);
          const last = stages[stages.length - 1];
          // A final $count returns one row and forbids an explicit page.
          return last !== undefined && '$count' in last
            ? { pipeline: stages }
            : { pipeline: stages, page: isDirectPipeline(stages) ? { mode: 'cursor', size: MAX_PAGE_SIZE } : { mode: 'offset', page: 1, size: MAX_PAGE_SIZE } };
        }, (data: { items: R[] }) => data.items, extractPipelineTargets(pipeline)),
      aggregatePage: <R = Record<string, unknown>>(pipeline: Record<string, unknown>[], options: AggregatePageOptions = {}) => {
        const page = options.page ?? 1, pageSize = options.pageSize ?? MAX_PAGE_SIZE;
        assertAggregatePage(page, pageSize);
        const last = pipeline[pipeline.length - 1];
        if (last !== undefined && '$count' in last) {
          throw new TypeError('A final $count does not accept pagination; use query.aggregate or query.count.');
        }
        return one('aggregate', async () => ({
          pipeline: await this.prepareStages(pipeline),
          page: { mode: 'offset', page, size: pageSize },
        }), (data: AggregatePage<R>) => ({ items: data.items, pageInfo: data.pageInfo }), extractPipelineTargets(pipeline));
      },
      get: (ids, options = {}) => {
        const unique = uniqueReadIds(ids);
        return one('get', async () => ({ ids: unique, projection: options.projection }),
          (data: RecordGetResult) => ({ items: data.items.map((record) => toDoc<T>(record)), missing: data.missing }));
      },
    };
  }

  /** Distinct values of a field (every page). */
  async distinct(field: string, filter: Filter = {}): Promise<unknown[]> {
    const values: unknown[] = [];
    for (let page = 1; ; page += 1) {
      const result = await this.post<{ items: { _id: unknown }[]; pageInfo: PageInfo }>('recordAggregatePipeline', {
        pipeline: [{ $match: filter }, { $group: { _id: `$${field}` } }],
        page: { mode: 'offset', page, size: MAX_PAGE_SIZE },
      });
      values.push(...result.items.map(item => item._id));
      if (!result.pageInfo.hasMore) return values;
    }
  }

  /**
   * Runs a pipeline (`$match`, `$sort`, `$group`, `$project`, `$set`,
   * `$lookup`, `$unionWith`, `$branch`, `$unwind`, `$skip`, `$limit`, `$count`). `$sort` accepts
   * `{ field: 1 | -1 }`; `$lookup` and `$unionWith` take `from` (a declared collection or
   * alias of this App) instead of a collection ID. Rows are whatever the
   * pipeline outputs, not wrapped records.
   * `$unionWith` appends records from its optional nested pipeline, retaining
   * duplicates. Group to deduplicate and sort before global pagination. It
   * requires the matching backend; source permissions and query budgets apply.
   * `$branch` runs multiple pipelines over the same input once on a matching
   * backend, then appends their rows in branch order. Foreign reads in each
   * branch still require the usual grants and indexes.
   *
   * Pipelines of only `$match` / `$sort` page by cursor; any other stage pages
   * by offset (UNS rejects cursors for transformed results). The `$exists`,
   * `$distinct` and `$frequencies` stages are listed in the UNS schema but not
   * executed by the record pipeline; use `countDocuments`, `distinct` or `$group`.
   * Pages default to 200; batchSize may request more with the matching backend.
   * Response byte budgets, timeouts and backend offset limits still apply.
   */
  aggregate<R = Record<string, unknown>>(pipeline: Record<string, unknown>[]): Cursor<R> {
    // Recovery also re-resolves declared and external lookup/union targets before a retry.
    return new Cursor<R>(({ token, size }) => {
      const collections = [...new Set([this.definition, ...extractPipelineTargets(pipeline).map(this.runtime.lookup)])];
      return this.runtime.recover(() => this.aggregatePage<R>(pipeline, token, size), { collections, retry: typeof token !== 'string' });
    }, {}, MAX_AGGREGATE_PAGE_SIZE);
  }

  private async aggregatePage<R>(
    pipeline: Record<string, unknown>[],
    token: PageToken | null,
    size: number,
  ): Promise<Page<R>> {
    assertAggregatePage(typeof token === 'number' ? token : 1, size);
    const stages = await this.prepareStages(pipeline);
    const last = stages[stages.length - 1];
    if (last !== undefined && '$count' in last) {
      // A final $count returns one row and forbids an explicit page.
      const result = await this.send<{ items: R[] }>('recordAggregatePipeline', { pipeline: stages });
      return { items: result.items, next: null };
    }
    if (isDirectPipeline(stages)) {
      const result = await this.send<{ items: R[]; pageInfo: PageInfo }>('recordAggregatePipeline', {
        pipeline: stages,
        page: { mode: 'cursor', size, ...(typeof token === 'string' ? { cursor: token } : {}) },
      });
      return { items: result.items, next: result.pageInfo.hasMore && result.pageInfo.nextCursor ? result.pageInfo.nextCursor : null };
    }
    const page = typeof token === 'number' ? token : 1;
    const result = await this.send<{ items: R[]; pageInfo: PageInfo }>('recordAggregatePipeline', {
      pipeline: stages,
      page: { mode: 'offset', page, size },
    });
    return {
      items: result.items,
      next: result.pageInfo.hasMore ? (result.pageInfo.nextPage ?? page + 1) : null,
    };
  }

  /** Converts `$sort` objects and resolves declared lookup/union sources recursively. */
  private async prepareStages(pipeline: readonly Record<string, unknown>[]): Promise<Record<string, unknown>[]> {
    return Promise.all(
      pipeline.map(async (stage) => {
        if ('$sort' in stage && !Array.isArray(stage.$sort)) {
          return { ...stage, $sort: toSortPairs(stage.$sort as Sort) };
        }
        if (isBranchPipelines(stage.$branch)) {
          return { ...stage, $branch: await Promise.all(stage.$branch.map(branch => this.prepareStages(branch))) };
        }
        for (const operator of ['$lookup', '$unionWith']) {
          if (!stage[operator] || typeof stage[operator] !== 'object') continue;
          const { from, pipeline: inner, ...configuration } = stage[operator] as Record<string, unknown>;
          const resolved: Record<string, unknown> = { ...configuration };
          if (from !== undefined) resolved.collectionId = await this.runtime.resolve(from as CollectionTarget | string);
          if (Array.isArray(inner)) resolved.pipeline = await this.prepareStages(inner as Record<string, unknown>[]);
          return { ...stage, [operator]: resolved };
        }
        return stage;
      }),
    );
  }

  /* --------------------------------- writes --------------------------------- */

  /** Returns the creation snapshot in the same write; replay preserves that snapshot and requires current read access. */
  async insertOne(document: TInput & { _id?: string }, options: Extract<InsertOneOptions, { returnDocument: 'after' }> & { projection?: never }): Promise<{ insertedId: string; value: WithMeta<T> }>;
  async insertOne(document: TInput & { _id?: string }, options: Extract<InsertOneOptions, { returnDocument: 'after' }>): Promise<{ insertedId: string; value: WithMeta<DeepPartial<T>> }>;
  async insertOne(document: TInput & { _id?: string }, options?: Extract<InsertOneOptions, { returnDocument?: 'none' }>): Promise<{ insertedId: string }>;
  async insertOne(document: TInput & { _id?: string }, options: InsertOneOptions): Promise<{ insertedId: string; value?: WithMeta<DeepPartial<T>> }>;
  async insertOne(document: TInput & { _id?: string }, options: InsertOneOptions = {}): Promise<{ insertedId: string; value?: WithMeta<T> | WithMeta<DeepPartial<T>> }> {
    this.assertWritable();
    const { id, data } = validateDocument(this.definition, document as Record<string, unknown>);
    const result = await this.post<{ insertedId: string; value: UnsRecord }>('recordInsertOne', {
      id, data, idempotencyKey: options.idempotencyKey, returnDocument: options.returnDocument, projection: options.projection,
    });
    if (options.returnDocument === 'after') return { insertedId: result.insertedId, value: toDoc<T>(result.value) };
    return { insertedId: result.insertedId };
  }

  /** Inserts up to 200 documents atomically (all or none). */
  async insertMany(
    documents: readonly (TInput & { _id?: string })[],
    options: { idempotencyKey?: string } = {},
  ): Promise<{ insertedCount: number; insertedIds: string[] }> {
    this.assertWritable();
    if (documents.length === 0) return { insertedCount: 0, insertedIds: [] };
    assertAtomicBatch('insertMany', documents.length);
    const prepared = documents.map((document) => validateDocument(this.definition, document as Record<string, unknown>));
    const result = await this.post<WriteResult>('recordBulkWrite', {
      operations: prepared.map(({ id, data }) => ({ insertOne: compact({ id, data }) })),
      ordered: true,
      atomic: true,
      idempotencyKey: options.idempotencyKey,
    });
    assertNoWriteErrors(result, 'insertMany');
    return { insertedCount: result.insertedCount ?? 0, insertedIds: idsInOrder(result.insertedIds) };
  }

  async updateOne(
    filter: Filter,
    update: Update,
    options: UpdateOptions = {},
  ): Promise<{ matchedCount: number; modifiedCount: number; upsertedId: string | null }> {
    this.assertWritable();
    const result = await this.post<WriteResult>('recordUpdateOne', {
      filter,
      update: validateUpdate(this.definition, update),
      upsert: options.upsert,
      expectedRevision: options.expectedRevision,
      sort: toSortPairs(options.sort),
      arrayFilters: options.arrayFilters,
      idempotencyKey: options.idempotencyKey,
    });
    return { matchedCount: result.matchedCount ?? 0, modifiedCount: result.modifiedCount ?? 0, upsertedId: result.upsertedId ?? null };
  }

  /**
   * Updates every match like Mongo's updateMany: documents commit one by one
   * (not atomically), following `resumeAfter` until every match is processed.
   * A failure after some documents committed keeps its code but is
   * `execution: "committed"`, with the cumulative counts and
   * `details.resumeAfter`; pass that back as `resumeAfter` to continue
   * instead of repeating the call. Use `updateManyAtomic` for one atomic
   * matching range, or `data.transact` for distinct steps within its negotiated capacity.
   */
  async updateMany(
    filter: Filter,
    update: Update,
    options: Pick<UpdateOptions, 'arrayFilters'> & { resumeAfter?: string } = {},
  ): Promise<{ matchedCount: number; modifiedCount: number }> {
    this.assertWritable();
    const validated = validateUpdate(this.definition, update);
    let matchedCount = 0;
    let modifiedCount = 0;
    await this.writeEach('updateMany', 'recordUpdateMany', { filter, update: validated, arrayFilters: options.arrayFilters }, options.resumeAfter, (result) => {
      matchedCount += result.matchedCount ?? 0;
      modifiedCount += result.modifiedCount ?? 0;
      return { matchedCount, modifiedCount };
    });
    return { matchedCount, modifiedCount };
  }

  /**
   * Selects and updates every match in one server transaction. No client-side
   * enumeration, batch splitting or fallback to partial updateMany. Server
   * resource limits still apply; failures leave the whole range unchanged
   * unless the outcome is unknown, which is surfaced without automatic replay.
   * `$currentDate` uses the same database transaction clock for every match.
   */
  async updateManyAtomic(filter: Filter, update: Update, options: UpdateManyAtomicOptions = {}): Promise<UpdateManyAtomicResult> {
    this.assertWritable();
    const validated = validateUpdate(this.definition, update);
    if (options.requireIndexesReady && !isCollectionDefinition(this.definition)) {
      throw new TypeError('Atomic range index readiness requires a declared collection, not an external or existing-ID reference.');
    }
    return this.runtime.recover(async () => {
      const collectionId = await this.runtime.resolve(this.definition);
      if (options.requireIndexesReady) await this.runtime.assertIndexesReady(this.definition, collectionId);
      return this.runtime.call<UpdateManyAtomicResult>('recordUpdateManyAtomic', compact({
        collectionId, filter, update: validated, arrayFilters: options.arrayFilters,
        idempotencyKey: options.idempotencyKey, dryRun: options.dryRun,
      }), { signal: this.runtime.signal(), retryUnknown: false });
    }, { collections: [this.definition] });
  }

  /** Runs a non-atomic many-write page by page; see updateMany for failures. */
  private async writeEach(
    name: string,
    operation: UnsV2OperationName,
    body: Record<string, unknown>,
    from: string | undefined,
    add: (result: WriteResult) => Record<string, number>,
  ): Promise<void> {
    let resumeAfter = from;
    let committed: Record<string, number> | undefined;
    do {
      let result: ManyPage;
      try {
        result = await this.post<ManyPage>(operation, { ...body, atomic: false, resumeAfter });
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        // UNS reports what the failed page itself committed, with where to continue.
        const page = error.execution === 'committed' ? (error.details as ManyPage) : undefined;
        const totals = page ? add(page) : committed;
        // Nothing of this call took effect: the page's own error tells the truth.
        if (!totals || !Object.values(totals).some((value) => value > 0)) throw error;
        throw partialWrite(name, totals, page ? (page.resumeAfter ?? undefined) : resumeAfter, error);
      }
      committed = add(result);
      assertNoWriteErrors(result, name, committed);
      resumeAfter = result.hasMore && result.resumeAfter ? result.resumeAfter : undefined;
    } while (resumeAfter);
  }

  /**
   * Replaces the whole body. Fields written by another App version and not in
   * this declaration are lost — prefer `updateOne` with `$set`.
   */
  async replaceOne(
    filter: Filter,
    replacement: TInput,
    options: Omit<UpdateOptions, 'arrayFilters'> = {},
  ): Promise<{ matchedCount: number; modifiedCount: number; upsertedId: string | null }> {
    this.assertWritable();
    const { data } = validateDocument(this.definition, replacement as Record<string, unknown>);
    const result = await this.post<WriteResult>('recordReplaceOne', {
      filter,
      replacement: data,
      upsert: options.upsert,
      expectedRevision: options.expectedRevision,
      sort: toSortPairs(options.sort),
      idempotencyKey: options.idempotencyKey,
    });
    return { matchedCount: result.matchedCount ?? 0, modifiedCount: result.modifiedCount ?? 0, upsertedId: result.upsertedId ?? null };
  }

  /** Soft-deletes one record; requires `uns.delete` on the App key. */
  async deleteOne(filter: Filter, options: Pick<UpdateOptions, 'expectedRevision' | 'sort' | 'idempotencyKey'> = {}): Promise<{ deletedCount: number }> {
    this.assertWritable();
    const result = await this.post<WriteResult>(
      'recordDeleteOne',
      { filter, expectedRevision: options.expectedRevision, sort: toSortPairs(options.sort), idempotencyKey: options.idempotencyKey },
    );
    return { deletedCount: result.deletedCount ?? 0 };
  }

  /**
   * Soft-deletes every match, one document at a time like Mongo's deleteMany
   * (not atomic), following `resumeAfter`; requires `uns.delete` on the App
   * key. Failures after committed deletes report them as updateMany does.
   */
  async deleteMany(filter: Filter, options: { resumeAfter?: string } = {}): Promise<{ deletedCount: number }> {
    this.assertWritable();
    let deletedCount = 0;
    await this.writeEach('deleteMany', 'recordDeleteMany', { filter }, options.resumeAfter, (result) => {
      deletedCount += result.deletedCount ?? 0;
      return { deletedCount };
    });
    return { deletedCount };
  }

  /**
   * Atomic read-modify-write. A state transition puts the expected state in
   * the filter: `findOneAndUpdate({ _id, status: "DRAFT" }, { $set: { status: "SUBMITTED" } })`
   * returns null when another request moved the record first.
   */
  async findOneAndUpdate(filter: Filter, update: Update, options: FindOneAndOptions = {}): Promise<WithMeta<T> | null> {
    this.assertWritable();
    const result = await this.post<{ value: UnsRecord | null }>('recordUpdateOne', {
      filter,
      update: validateUpdate(this.definition, update),
      upsert: options.upsert,
      expectedRevision: options.expectedRevision,
      sort: toSortPairs(options.sort),
      arrayFilters: options.arrayFilters,
      returnDocument: options.returnDocument ?? 'after',
      projection: options.projection,
      idempotencyKey: options.idempotencyKey,
    });
    return result.value ? toDoc<T>(result.value) : null;
  }

  async findOneAndReplace(
    filter: Filter,
    replacement: TInput,
    options: Omit<FindOneAndOptions, 'arrayFilters'> = {},
  ): Promise<WithMeta<T> | null> {
    this.assertWritable();
    const { data } = validateDocument(this.definition, replacement as Record<string, unknown>);
    const result = await this.post<{ value: UnsRecord | null }>('recordReplaceOne', {
      filter,
      replacement: data,
      upsert: options.upsert,
      expectedRevision: options.expectedRevision,
      sort: toSortPairs(options.sort),
      returnDocument: options.returnDocument ?? 'after',
      projection: options.projection,
      idempotencyKey: options.idempotencyKey,
    });
    return result.value ? toDoc<T>(result.value) : null;
  }

  async findOneAndDelete(
    filter: Filter,
    options: Pick<FindOneAndOptions, 'expectedRevision' | 'sort' | 'projection' | 'idempotencyKey'> = {},
  ): Promise<WithMeta<T> | null> {
    this.assertWritable();
    const result = await this.post<{ value: UnsRecord | null }>(
      'recordDeleteOne',
      {
        filter,
        expectedRevision: options.expectedRevision,
        sort: toSortPairs(options.sort),
        projection: options.projection,
        idempotencyKey: options.idempotencyKey,
        returnDocument: 'before',
      },
    );
    return result.value ? toDoc<T>(result.value) : null;
  }

  /** Up to 200 mixed single-record writes in one atomic call (insertOne / updateOne / replaceOne / deleteOne). */
  async bulkWrite(
    operations: readonly BulkOperation[],
    options: { idempotencyKey?: string } = {},
  ): Promise<{
    insertedCount: number;
    matchedCount: number;
    modifiedCount: number;
    deletedCount: number;
    upsertedCount: number;
    insertedIds: Record<number, string>;
    upsertedIds: Record<number, string>;
  }> {
    this.assertWritable();
    assertAtomicBatch('bulkWrite', operations.length);
    const mapped = operations.map((operation) => {
      if ('insertOne' in operation) {
        const { id, data } = validateDocument(this.definition, operation.insertOne.document);
        return { insertOne: compact({ id, data }) };
      }
      if ('updateOne' in operation) {
        const { filter, update, upsert, sort } = operation.updateOne;
        return { updateOne: compact({ filter, update: validateUpdate(this.definition, update), upsert, sort: toSortPairs(sort) }) };
      }
      if ('replaceOne' in operation) {
        const { filter, replacement, upsert, sort } = operation.replaceOne;
        const { data } = validateDocument(this.definition, replacement);
        return { replaceOne: compact({ filter, replacement: data, upsert, sort: toSortPairs(sort) }) };
      }
      if ('deleteOne' in operation) {
        return { deleteOne: compact({ filter: operation.deleteOne.filter, sort: toSortPairs(operation.deleteOne.sort) }) };
      }
      throw new Error(
        `Unsupported bulkWrite operation ${Object.keys(operation).join(', ')}; use updateMany() / deleteMany() or data.transact().`,
      );
    });
    if (mapped.length === 0) {
      return { insertedCount: 0, matchedCount: 0, modifiedCount: 0, deletedCount: 0, upsertedCount: 0, insertedIds: {}, upsertedIds: {} };
    }
    const result = await this.post<WriteResult>(
      'recordBulkWrite',
      { operations: mapped, ordered: true, atomic: true, idempotencyKey: options.idempotencyKey },
    );
    assertNoWriteErrors(result, 'bulkWrite');
    const numericKeys = (ids: Record<string, string> | undefined) =>
      Object.fromEntries(Object.entries(ids ?? {}).map(([index, id]) => [Number(index), id]));
    return {
      insertedCount: result.insertedCount ?? 0,
      matchedCount: result.matchedCount ?? 0,
      modifiedCount: result.modifiedCount ?? 0,
      deletedCount: result.deletedCount ?? 0,
      upsertedCount: result.upsertedCount ?? 0,
      insertedIds: numericKeys(result.insertedIds),
      upsertedIds: numericKeys(result.upsertedIds),
    };
  }
}
