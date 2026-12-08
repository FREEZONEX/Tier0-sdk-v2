/**
 * `@tier0/sdk-v2/data` — server-only App data layer over Tier0 UNS collections.
 *
 *   import { createDataClient, defineCollection } from '@tier0/sdk-v2/data';
 *
 *   const data = createDataClient({ collections: [workOrders] });
 *   const open = await data.collection(workOrders).find({ status: 'OPEN' }, { limit: 50 }).toArray();
 *
 * Declarations (`access: 'read' | 'readwrite'`) are ensured in one batch on first access. Requires `zod` 4.
 * Client code imports declarations and types from `@tier0/sdk-v2/data/define`.
 */
export { createDataClient } from './client.js';
export { batchRecordIds, MAX_BATCH_QUERIES } from './client.js';
export { MAX_TRANSACTION_ITEMS } from './transaction-limits.js';
export type { TransactionLimits } from './transaction-limits.js';
export type { BatchQueries, BatchResults, DataClient, DataClientConfig, QueryBatchScope, SettledBatchResults, TransactAction, TransactOptions, TransactResult, TransactResultItem, TransactStep } from './client.js';
export type { DataRequestObservation, DataRequestObserver } from './call.js';
export type { DataEnvironment, EnsureAffectedApp, EnsureConfirmation, EnsureConflict, EnsureIncompatibility, EnsureNote, EnsureResult, EnsureState, EnsureStatus, EnsureWarning, Logger } from './bootstrap.js';
export { MAX_ATOMIC_ITEMS, MAX_GET_IDS } from './collection.js';
export type { AggregatePage, AggregatePageOptions, BatchQuery, BulkOperation, CappedCount, Collection, CollectionQueries, Cursor, DeepPartial, FoundPage, ValueCount, FindOneAndOptions, FindOptions, FindPageOptions, InsertOneOptions, Projection, Update, UpdateOptions, UpdateManyAtomicOptions, UpdateManyAtomicResult, WithMeta } from './collection.js';
export type { FindCursorPageOptions, FoundCursorPage } from './collection.js';
export { runDetached, runWithAbortSignal } from './context.js';
export { SUBSCRIBE_IDLE_TIMEOUT_MS } from './subscribe.js';
export type { RecordChange, SubscribeOptions, SubscriptionEvent } from './subscribe.js';
export { createChangeRelay } from './relay.js';
export type { ChangeRelay, ChangeRelayOptions, ChangeRelaySource, ChangeRelayStatus, ChangeRelayStreamOptions, RelayedChange } from './relay.js';
export { ACCESS_REASONS, DataError, FACE_REASONS } from './error.js';
export { ALIAS_PATTERN, isCollectionDefinition, isCollectionIdReference, isExternalAliasReference, isReadOnlyDefinition } from './define.js';
export { EXTERNAL_REFRESH_INTERVAL_MS } from './external-context.js';
export * from './declarations.js';
export { toSortPairs } from './sort.js';
export type { Filter, Sort, SortDirection, SortPairs } from './sort.js';
