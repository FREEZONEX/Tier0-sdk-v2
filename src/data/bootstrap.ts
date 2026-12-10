/**
 * First-access bootstrap: one batched `ensure` of every declared collection.
 *
 * - ensure only creates or widens; storage never narrows from here, so old
 *   and new code may cold-start in any order. On current single-face release
 *   servers, Preview and deployments share the same UNS collections.
 * - Read declarations (`access: 'read'`) never change a table locally and
 *   refuse writes locally; on servers supporting read declarations, `verified`
 *   resolves the ID, `incompatible` means the linked table lacks declared
 *   fields, and `unbound` means no table is linked yet.
 * - Per-alias outcomes, other aliases keep working (for servers that emit
 *   extended statuses; single-face release servers return `created` /
 *   `unchanged` / `widened`):
 *   - `needsConfirmation`: Preview fails calls on that alias with
 *     SCHEMA_CONFIRMATION_REQUIRED (409) until a user confirms; a deployment
 *     logs it and serves the stored structure.
 *   - `incompatible`: Preview fails with COLLECTION_SCHEMA_INCOMPATIBLE (409);
 *     a deployment logs it and keeps serving.
 *   - `unbound`: every runtime fails with COLLECTION_UNBOUND (503); a call
 *     ensures again at most once per REBUILD_INTERVAL_MS.
 *   The SDK never sends `expectedRevision` or `face`.
 * - The result is memoized per client, i.e. per server process; a client
 *   built from edited declarations ensures again.
 *   Failures are not memoized: a later call retries (an imported App may
 *   answer "hosted App is not ready").
 * - Seed documents are inserted only for collections ensure reports as
 *   `created`: fixed `_id`s, atomic chunks of 200 with a stable idempotency
 *   key per chunk, so a failed chunk (outcome unknown, or marked safe to
 *   resend) is replayed after a short wait instead of duplicated. Preview and
 *   deployments write them the same way, as the App, with the App's key
 *   the platform provides.
 * - Preview throws on SCHEMA_CONFLICT and warnings so the worker sees them;
 *   a deployment logs them and keeps serving with the IDs it has.
 * - Self-healing: a Preview reset hard-deletes collections, and a worker or
 *   admin may archive one, while this process still holds the old IDs. A
 *   record call that fails with `data.reason` COLLECTION_NOT_FOUND or
 *   COLLECTION_NOT_GRANTED drops the memo, ensures again (seeding what is created)
 *   and retries the call once, but only when a collection ID actually
 *   changed. Rebuilds are limited to one per REBUILD_INTERVAL_MS per client;
 *   APP_GRANT_REVOKED is never retried (ensure itself reports it).
 * - `ignored` notes never fail a request. ensure never writes annotations, so
 *   an edited name, `.describe()` or collection description comes back as
 *   ANNOTATION_NOT_APPLIED; it is logged as a warning pointing at
 *   metadata:updateOne for names, or schema:replace for schema annotations.
 */
import { createHash } from 'node:crypto';
import type { DataCall } from './call.js';
import { assertNoWriteErrors, MAX_ATOMIC_ITEMS } from './collection.js';
import type { CollectionDefinition } from './define.js';
import { ACCESS_REASONS, collectionUnboundError, DataError } from './error.js';
import { compileCollection, validateDocument, type CompiledCollection } from './schema.js';

export type DataEnvironment = 'preview' | 'deployed';

export interface EnsureWarning {
  code: string;
  path?: string;
  message?: string;
}

export interface EnsureNote {
  path: string;
  reason?: string;
  message?: string;
}

/**
 * Per-declaration ensure outcome. Single-face release servers return `created` / `widened` / `unchanged`.
 * Extended statuses (`activated`, `verified`, `needsConfirmation`, `incompatible`, `unbound`) are retained for
 * backward compatibility and handled per runtime when returned by the server; see `createBootstrap`.
 */
export type EnsureStatus =
  | 'created'
  | 'activated'
  | 'widened'
  | 'unchanged'
  | 'verified'
  | 'incompatible'
  | 'unbound'
  | 'needsConfirmation';

export interface EnsureAffectedApp {
  appId: string;
  appName?: string;
  permissionLevel?: 'read' | 'readwrite';
  inTrash?: boolean;
}

export interface EnsureConfirmation {
  /** Present when Preview recorded a schema change request a user can confirm. */
  requestId?: string;
  revision: number;
  changeDigest?: string;
  expiresAt?: number;
  affectedApps?: EnsureAffectedApp[];
  affectedTopics?: unknown[];
  affectedStreams?: unknown[];
}

export interface EnsureIncompatibility {
  missingPaths: string[];
  typeConflicts: { path: string; expected: string; actual: string }[];
}

export interface EnsureResult {
  alias: string;
  /** Physical UNS collection ID; empty for `unbound`. */
  collectionId: string;
  /**
   * @deprecated Legacy app-env-split dual-face field retained for backward compatibility.
   * Absent on single-face release servers where `collectionId` is the sole collection identity.
   */
  logicalId?: string | null;
  /**
   * @deprecated Legacy app-env-split dual-face field retained for backward compatibility.
   * Preview and deployments share a single UNS data face on current release servers.
   */
  face?: 'draft' | 'published';
  access?: 'read' | 'readwrite';
  permissionLevel?: 'read' | 'readwrite' | null;
  revision: number;
  status: EnsureStatus;
  ignored?: EnsureNote[];
  warnings?: EnsureWarning[];
  indexStatus?: unknown[];
  changes?: Record<string, unknown>;
  confirmation?: EnsureConfirmation | null;
  incompatibility?: EnsureIncompatibility | null;
}

export interface EnsureConflict {
  alias: string;
  collectionId?: string;
  path?: string;
  reason?: string;
  current?: string;
  declared?: string;
}

export interface EnsureState {
  appId?: string;
  results: EnsureResult[];
  /** Lower-cased alias → collection ID. */
  collectionIds: Map<string, string>;
  /** Declarations that conflicted in a deployment (served with their existing ID, if any). */
  conflicts: EnsureConflict[];
  /**
   * Lower-cased alias → the error every call on that alias raises: `unbound` everywhere, and in Preview
   * `needsConfirmation` / `incompatible`. Other aliases keep working.
   */
  blocked: Map<string, DataError>;
}

export interface Logger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface BootstrapConfig {
  call: DataCall;
  collections: readonly CollectionDefinition[];
  environment: DataEnvironment;
  logger: Logger;
}

const SEED_ATTEMPTS = 3;
/** Wait before replaying seed chunk attempt n+1: n × this. */
export const SEED_RETRY_MS = 1_000;

/** At most one self-healing rebuild per client in this window. */
export const REBUILD_INTERVAL_MS = 30_000;

/**
 * Whether a record call failed because the collection ID it used is gone or
 * no longer granted, by UNS's stable `data.reason` code. Archive and Preview
 * purge also remove the App grant, so most stale IDs answer
 * COLLECTION_NOT_GRANTED or COLLECTION_NOT_FOUND. APP_PERMISSION_MISSING (the
 * key lacks e.g. `uns.delete`) and APP_GRANT_REVOKED are not stale IDs.
 */
export function isStaleCollectionError(error: unknown): boolean {
  return (
    error instanceof DataError &&
    (error.reason === ACCESS_REASONS.notGranted || error.reason === ACCESS_REASONS.notFound)
  );
}

function sameCollectionIds(a: EnsureState, b: EnsureState): boolean {
  if (a.collectionIds.size !== b.collectionIds.size) return false;
  for (const [alias, id] of a.collectionIds) {
    if (b.collectionIds.get(alias) !== id) return false;
  }
  return true;
}

/** Idempotency key of one seed chunk (UNS keys are at most 96 characters). */
function seedChunkKey(collectionId: string, chunk: number): string {
  return `seed-${createHash('sha256').update(collectionId).digest('hex').slice(0, 40)}-${chunk}`;
}

/** What to do about each SCHEMA_CONFLICT reason (CloudAppCollectionConflict.reason). */
const CONFLICT_HINTS: Record<string, string> = {
  TYPE_CONFLICT: "a field's type cannot change; use a new field name and backfill with updateMany",
  LIMIT_EXCEEDED: 'the joined schema exceeds a UNS limit (depth, properties, enum values or indexes); split the structure',
  OPEN_OBJECT: 'every object must be closed; declare it with z.object',
  ALIAS_IN_USE: 'the alias belongs to another collection; pick another alias',
  NAME_IN_USE:
    'a data table with this business name already exists in this folder; pick another name and keep the stable alias, or ask the user to link the existing table in App settings → Data',
  INVALID_INDEX: 'fix the index declaration',
  JOIN_UNSUPPORTED:
    'the stored schema holds a node the declaration cannot widen (e.g. enum values outside its range); repair it with schema:replace via the tier0 MCP',
};

function describeConflicts(conflicts: EnsureConflict[]): string {
  return conflicts
    .map((conflict) => {
      const where = `${conflict.alias}${conflict.path ? `.${conflict.path}` : ''}`;
      const types = conflict.current || conflict.declared ? ` (stored ${conflict.current ?? '?'}, declared ${conflict.declared ?? '?'})` : '';
      const hint = conflict.reason && CONFLICT_HINTS[conflict.reason] ? ` — ${CONFLICT_HINTS[conflict.reason]}` : '';
      return `  - ${where}: ${conflict.reason ?? 'conflict'}${types}${hint}`;
    })
    .join('\n');
}

function affectedAppsLabel(confirmation: EnsureConfirmation | null | undefined): string {
  const apps = confirmation?.affectedApps ?? [];
  return apps.length > 0 ? apps.map((app) => app.appName || app.appId).join(', ') : 'other Apps';
}

/** Preview: the declaration widens a table other Apps also link; a user has to confirm before it applies. */
export function schemaConfirmationRequiredError(result: EnsureResult): DataError {
  const confirmation = result.confirmation ?? undefined;
  return new DataError({
    message:
      `Collection "${result.alias}" is also linked by ${affectedAppsLabel(confirmation)}; widening it needs the user's confirmation, ` +
      'so nothing was changed. Ask the user to confirm the schema change (Builder confirmation card or UNS console), then retry.',
    status: 409,
    code: 'SCHEMA_CONFIRMATION_REQUIRED',
    execution: 'notStarted',
    details: {
      alias: result.alias,
      ...(confirmation?.requestId ? { requestId: confirmation.requestId } : {}),
      revision: confirmation?.revision ?? result.revision,
      changes: result.changes ?? {},
      affectedApps: confirmation?.affectedApps ?? [],
    },
  });
}

/** Preview: a read declaration whose linked table does not provide the declared fields. */
export function schemaIncompatibleError(result: EnsureResult): DataError {
  const incompatibility = result.incompatibility ?? { missingPaths: [], typeConflicts: [] };
  const parts = [
    ...(incompatibility.missingPaths ?? []).map((path) => `missing ${path}`),
    ...(incompatibility.typeConflicts ?? []).map((conflict) => `${conflict.path} is ${conflict.actual}, declared ${conflict.expected}`),
  ];
  return new DataError({
    message:
      `The table linked to "${result.alias}" does not satisfy its read declaration${parts.length ? ` (${parts.join('; ')})` : ''}. ` +
      'Declare only fields the table has, or link another table.',
    status: 409,
    code: 'COLLECTION_SCHEMA_INCOMPATIBLE',
    execution: 'notStarted',
    details: {
      alias: result.alias,
      missingPaths: incompatibility.missingPaths ?? [],
      typeConflicts: incompatibility.typeConflicts ?? [],
    },
  });
}

/** Whether a failed ensure is the whole-request SCHEMA_CONFLICT (also when UNS's reason became the code). */
function isSchemaConflict(error: DataError): boolean {
  return error.code === 'SCHEMA_CONFLICT' || error.details.upstreamCode === 'SCHEMA_CONFLICT';
}

/** Conflicts a SCHEMA_CONFLICT reports; a reason-only answer (e.g. NAME_IN_USE with `alias`) counts as one. */
function reportedConflicts(error: DataError): EnsureConflict[] {
  if (Array.isArray(error.details.conflicts)) return error.details.conflicts as EnsureConflict[];
  const alias = error.details.alias;
  return typeof alias === 'string' ? [{ alias, reason: error.reason ?? error.code }] : [];
}

function notePath(alias: string, note: EnsureNote): string {
  return note.path ? `${alias}.${note.path}` : alias;
}

/** The App's link is read while the declaration says readwrite: writes fail server-side; not a schema problem. */
export const GRANT_LEVEL_READ = 'GRANT_LEVEL_READ';

/** Copy of a stored per-alias error, so every failed call gets its own stack. */
function rethrown(error: DataError): DataError {
  return new DataError({
    message: error.message,
    status: error.status,
    code: error.code,
    reason: error.reason,
    execution: error.execution,
    details: { ...error.details },
  });
}

function describeWarnings(results: EnsureResult[]): string {
  return results
    .flatMap((result) =>
      (result.warnings ?? []).filter((warning) => warning.code !== GRANT_LEVEL_READ).map(
        (warning) => `  - ${result.alias}${warning.path ? `.${warning.path}` : ''}: ${warning.code}${warning.message ? ` — ${warning.message}` : ''}`,
      ),
    )
    .join('\n');
}

export function createBootstrap(config: BootstrapConfig) {
  const { call, collections, environment, logger } = config;
  let pending: Promise<EnsureState> | null = null;
  let lastRebuild = Number.NEGATIVE_INFINITY;
  /** When the last ensure answered; an `unbound` alias asks again at most once per REBUILD_INTERVAL_MS. */
  let ensuredAt = Number.NEGATIVE_INFINITY;

  async function requestEnsure(items: CompiledCollection[]) {
    return call<{ appId?: string; results: EnsureResult[] }>('appCollectionsEnsure', { collections: items });
  }

  async function insertSeedChunk(collectionId: string, chunk: number, documents: { id?: string; data: Record<string, unknown> }[]) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await call<{ writeErrors?: Record<string, unknown>[] }>('recordBulkWrite', {
          collectionId,
          operations: documents.map(document => ({ insertOne: document })),
          ordered: true,
          atomic: true,
          idempotencyKey: seedChunkKey(collectionId, chunk),
        });
        assertNoWriteErrors(result, 'seed');
        return;
      } catch (error) {
        // The chunk key is stable, so replaying is safe even when the outcome is unknown: a chunk
        // that did commit replays its receipt. Wait first, so a write still running can finish.
        if (!(error instanceof DataError) || !(error.outcomeUnknown || error.retry.safe) || attempt >= SEED_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, SEED_RETRY_MS * attempt));
      }
    }
  }

  async function writeSeeds(results: EnsureResult[]) {
    for (const result of results) {
      if (result.status !== 'created') continue;
      const definition = collections.find((candidate) => candidate.alias.toLowerCase() === result.alias.toLowerCase());
      const seed = definition?.seed;
      if (!definition || !seed || seed.length === 0) continue;
      try {
        const documents = seed.map((document) => {
          const { id, data } = validateDocument(definition, document as Record<string, unknown>);
          return { id, data };
        });
        for (let start = 0; start < documents.length; start += MAX_ATOMIC_ITEMS) {
          await insertSeedChunk(result.collectionId, start / MAX_ATOMIC_ITEMS, documents.slice(start, start + MAX_ATOMIC_ITEMS));
        }
        logger.info(`[data] seeded ${documents.length} record(s) into "${result.alias}"`);
      } catch (error) {
        // The collection exists now; a later ensure reports "unchanged" and
        // never re-seeds, so the failure must be visible in the server log.
        logger.error(`[data] seed for new collection "${result.alias}" failed; it keeps the chunks written so far:`, error);
      }
    }
  }

  async function run(payload: CompiledCollection[]): Promise<EnsureState> {
    const conflicts: EnsureConflict[] = [];
    let remaining = payload;
    let response: { appId?: string; results: EnsureResult[] } = { results: [] };
    while (remaining.length > 0) {
      try {
        response = await requestEnsure(remaining);
        break;
      } catch (error) {
        if (!(error instanceof DataError) || !isSchemaConflict(error)) throw error;
        const reported = reportedConflicts(error);
        const summary = describeConflicts(reported);
        if (environment === 'preview') {
          throw new DataError({
            message:
              `The collection declarations conflict with the stored collection schemas; nothing was changed:\n${summary}`,
            status: 409,
            code: 'SCHEMA_CONFLICT',
            upstreamStatus: error.upstreamStatus,
            requestId: error.requestId,
            execution: error.execution,
            attempts: error.attempts,
            details: error.details,
          });
        }
        // A deployment keeps serving: drop the conflicting declarations (the
        // whole batch was rejected) and ensure the rest again.
        const conflicting = new Set(reported.map((conflict) => conflict.alias.toLowerCase()));
        const next = remaining.filter((item) => !conflicting.has(item.alias.toLowerCase()));
        if (next.length === remaining.length) throw error;
        logger.error(`[data] ensure: declarations conflict with stored schemas; serving them unchanged:\n${summary}`);
        conflicts.push(...reported);
        remaining = next;
      }
    }

    const results = response.results ?? [];
    const collectionIds = new Map<string, string>();
    const blocked = new Map<string, DataError>();
    for (const conflict of conflicts) {
      if (conflict.collectionId) collectionIds.set(conflict.alias.toLowerCase(), conflict.collectionId);
    }
    for (const result of results) {
      const key = result.alias.toLowerCase();
      const id = typeof result.collectionId === 'string' ? result.collectionId : '';
      if (result.status === 'unbound') {
        const declared = collections.find((candidate) => candidate.alias.toLowerCase() === key);
        blocked.set(key, collectionUnboundError(result.alias, result.access ?? declared?.access ?? 'read'));
        logger.warn(`[data] "${result.alias}" is not linked to a data table yet; calls on it fail with COLLECTION_UNBOUND until the user links one`);
        continue;
      }
      if (result.status === 'needsConfirmation') {
        if (environment === 'preview') {
          blocked.set(key, schemaConfirmationRequiredError(result));
        } else {
          // Only the publish flow applies a shared change, after the user confirms it; keep serving the stored structure.
          logger.error(
            `[data] "${result.alias}" is also linked by ${affectedAppsLabel(result.confirmation)}; its declared widening waits for a user's confirmation. ` +
              'Serving the stored structure.',
          );
        }
      } else if (result.status === 'incompatible') {
        const error = schemaIncompatibleError(result);
        if (environment === 'preview') blocked.set(key, error);
        else logger.error(`[data] ${error.message} Serving it unchanged.`);
      }
      if (id) collectionIds.set(key, id);
      const notes = result.ignored ?? [];
      const annotations = notes.filter((note) => note.reason === 'ANNOTATION_NOT_APPLIED');
      const directories = notes.filter((note) => note.reason === 'DIRECTORY_PATH_NOT_APPLIED');
      const wider = notes.filter((note) => note.reason !== 'ANNOTATION_NOT_APPLIED' && note.reason !== 'DIRECTORY_PATH_NOT_APPLIED');
      if (directories.length > 0) {
        logger.warn(
          `[data] ensure keeps existing collection locations; not applied: ${directories.map((note) => notePath(result.alias, note)).join(', ')}. ` +
            'A directoryPath declaration only places a new collection. Move existing collections explicitly through metadata operations when authorized.',
        );
      }
      if (wider.length > 0) {
        logger.info(
          `[data] "${result.alias}" storage is wider than this declaration (or has retired parts); ignored: ` +
            wider.map((note) => `${note.path || '(root)'} ${note.reason ?? ''}`.trim()).join(', '),
        );
      }
      if (annotations.length > 0) {
        // A hint, not an error: storage keeps its annotations and serves as before.
        logger.warn(
          `[data] ensure does not change stored names/titles/descriptions; not applied: ${annotations.map((note) => notePath(result.alias, note)).join(', ')}. ` +
            `Rename with metadata:updateOne via the tier0 MCP; apply schema annotations with schema:replace, selecting alias, recordSchema, indexes and description from compileCollection(...).`,
        );
      }
    }

    await writeSeeds(results);

    const readLinks = results.filter((result) => (result.warnings ?? []).some((warning) => warning.code === GRANT_LEVEL_READ));
    if (readLinks.length > 0) {
      logger.warn(
        `[data] linked read-only, declared readwrite: ${readLinks.map((result) => result.alias).join(', ')}. ` +
          'Writes to them are refused; declare access: "read", or ask the user to link them read/write in App settings → Data.',
      );
    }

    const warnings = describeWarnings(results);
    if (warnings) {
      if (environment === 'preview') {
        throw new DataError({
          message:
            `Collections were ensured with warnings:\n${warnings}\n` +
            'REQUIRED_NOT_ENFORCED: make the field optional again or narrow explicitly with schema:replace via the tier0 MCP. ' +
            'INDEX_BUILD_FAILED: fix the duplicate or invalid data, then the next ensure retries the index.',
          status: 500,
          code: 'SCHEMA_WARNINGS',
          // ensure did apply; only the warnings fail the Preview request.
          execution: 'committed',
          details: { results },
        });
      }
      logger.warn(`[data] ensure warnings:\n${warnings}`);
    }

    ensuredAt = Date.now();
    return { appId: response.appId, results, collectionIds, conflicts, blocked };
  }

  /** Ensures every declaration once per client; a failure is forgotten so the next call retries. */
  function ensure(): Promise<EnsureState> {
    pending ??= Promise.resolve()
      .then(() => run(collections.map(compileCollection)))
      .catch((error) => {
        pending = null;
        throw error;
      });
    return pending;
  }

  /**
   * Re-ensures after `before` turned out stale. Joins a rebuild already in
   * flight; otherwise rebuilds at most once per REBUILD_INTERVAL_MS. Resolves
   * whether any collection ID changed; ensure errors (APP_GRANT_REVOKED, …)
   * propagate.
   */
  async function rebuild(before: EnsureState, cause: DataError): Promise<boolean> {
    // Only owned IDs can be recovered by ensure; shared references must keep their original error.
    const failedId = cause.details.collectionId;
    if (typeof failedId === 'string' && ![...before.collectionIds.values()].includes(failedId)) return false;
    const current = ensure();
    const latest = await current;
    if (latest !== before) return !sameCollectionIds(before, latest);
    if (pending !== current) return !sameCollectionIds(before, await ensure());
    const now = Date.now();
    if (now - lastRebuild < REBUILD_INTERVAL_MS) return false;
    lastRebuild = now;
    logger.warn(`[data] a collection ID is no longer usable (${cause.code}: ${cause.message}); ensuring collections again`);
    pending = null;
    return !sameCollectionIds(before, await ensure());
  }

  /**
   * Runs one data call; when it fails on a stale collection ID, rebuilds and
   * runs it once more if an ID changed. `retry: false` (calls continuing a
   * cursor or resumeAfter token of the old collection) only rebuilds.
   */
  async function recover<R>(fn: () => Promise<R>, options: { retry?: boolean } = {}): Promise<R> {
    const before = await ensure();
    try {
      return await fn();
    } catch (error) {
      if (!isStaleCollectionError(error)) throw error;
      const changed = await rebuild(before, error as DataError);
      if (!changed || options.retry === false) throw error;
      return fn();
    }
  }

  /** Ensures again for an `unbound` alias once the interval passed, joining an ensure already in flight. */
  async function retryUnbound(before: EnsureState): Promise<EnsureState> {
    const current = ensure();
    const latest = await current;
    if (latest !== before) return latest;
    if (pending !== current || Date.now() - ensuredAt < REBUILD_INTERVAL_MS) return latest;
    ensuredAt = Date.now();
    pending = null;
    return ensure();
  }

  async function resolve(definition: CollectionDefinition): Promise<string> {
    const key = definition.alias.toLowerCase();
    let state = await ensure();
    if (state.blocked.get(key)?.code === 'COLLECTION_UNBOUND') state = await retryUnbound(state);
    const blockedBy = state.blocked.get(key);
    if (blockedBy) throw rethrown(blockedBy);
    const id = state.collectionIds.get(key);
    if (!id) {
      throw new DataError({
        message: `Collection "${definition.alias}" is unavailable: ensure did not return it (see the server log).`,
        status: 503,
        code: 'COLLECTION_UNAVAILABLE',
      });
    }
    return id;
  }

  return { ensure, resolve, recover, rebuild };
}
