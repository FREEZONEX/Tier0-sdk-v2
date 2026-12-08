import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { UNS_V2_OPERATIONS, UNS_V2_STREAM_OPERATIONS } from '../../src/uns-v2/generated.js';

// The 0.6.2 common contract includes Core-only graph metadata. Its presence here
// does not export the operation or authorize App credentials to invoke it.
const names = `dataDiscover collectionDescribe catalog graph namespace topics references jobs
recordTransactionExecute sampleAppend recordFind recordCount recordAggregatePipeline recordExplain
recordInsertOne recordUpdateOne recordReplaceOne recordDeleteOne recordUpdateMany recordDeleteMany recordBulkWrite
sampleLatestValues sampleDeleteRange appDataPolicyGet appDataPolicyUpdate dataAppContext recordSubscribe
appCollectionsEnsure appCollectionsSchemaReplace appCollectionsArchive appCollectionsRestore appCollectionsList appStreamAccessList
sampleFind sampleAggregate recordLock recordRenew recordUnlock recordGet recordRestore recordQueryBatch
metadataFind metadataCount metadataAggregate metadataInsertOne metadataUpdateOne metadataReplaceOne metadataDeleteOne
metadataUpdateMany metadataDeleteMany metadataRestore metadataBulkWrite metadataTransact`.split(/\s+/);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonical(item)]));
}

it('preserves the reviewed business-name Namespace contract with explicit App context and Stream view changes', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../contracts/uns-v2/manifest.json', import.meta.url), 'utf8'));
  const operations = Object.fromEntries(names.map(name => {
    const operation = manifest.operations.find((item: { name: string }) => item.name === name);
    expect(operation, name).toBeDefined();
    if (name === 'graph') expect(Object.hasOwn(UNS_V2_OPERATIONS, name)).toBe(false);
    else expect(Object.hasOwn(UNS_V2_OPERATIONS, name) || Object.hasOwn(UNS_V2_STREAM_OPERATIONS, name), name).toBe(true);
    return [name, operation];
  }));
  const schemas: Record<string, unknown> = {};
  const queue: string[] = Object.values(operations).flatMap(operation => [operation.request, operation.response]);
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if ('$ref' in value && typeof value.$ref === 'string' && value.$ref.startsWith('#/components/schemas/')) {
      queue.push(value.$ref.slice('#/components/schemas/'.length));
    }
    Object.values(value).forEach(visit);
  };
  while (queue.length) {
    const name = queue.pop()!;
    if (Object.hasOwn(schemas, name)) continue;
    expect(manifest.schemas[name], name).toBeDefined();
    schemas[name] = manifest.schemas[name];
    visit(schemas[name]);
  }
  expect(Object.keys(operations)).toHaveLength(53);
  expect(Object.keys(schemas)).toHaveLength(217);
  // Verify the approved context and neutral view deltas before comparing all
  // other operations and reachable schemas to the reviewed business-name digest.
  const appContext = schemas.AppContext as {
    properties: Record<string, { type?: string; enum?: string[]; description?: string }>;
    required: string[];
  };
  expect(Object.keys(appContext.properties.dataState).sort()).toEqual(['description', 'enum', 'type']);
  expect(appContext.properties.dataState.type).toBe('string');
  expect(appContext.properties.dataState.enum).toEqual(['uninitialized', 'ready']);
  expect(appContext.properties.dataState.description).toContain('APP_DATA_POLICY_DISABLED');
  expect(appContext.required.filter(name => name === 'dataState')).toHaveLength(1);
  const baselineSchemas = structuredClone(schemas);
  const metadataInput = baselineSchemas.MetadataCollectionInput as { properties: Record<string, unknown>; required: string[] };
  expect(metadataInput.required).not.toContain('samplePolicy');
  expect(metadataInput.properties.samplePolicy).toEqual({ $ref: '#/components/schemas/SamplePolicy' });
  expect(schemas.SamplePolicy).toMatchObject({ type: 'object', properties: {
    realtimeStream: { $ref: '#/components/schemas/SampleRealtimePolicy' },
    persistence: { $ref: '#/components/schemas/SamplePersistencePolicy' },
  } });
  expect(schemas.SampleRealtimePolicy).toMatchObject({ type: 'object', properties: { enabled: { type: 'boolean' } } });
  expect(schemas.SamplePersistencePolicy).toMatchObject({ type: 'object', properties: { mode: { type: 'string', enum: ['existing', 'none'] } } });
  delete metadataInput.properties.samplePolicy;
  delete baselineSchemas.SamplePolicy;
  delete baselineSchemas.SampleRealtimePolicy;
  delete baselineSchemas.SamplePersistencePolicy;
  const limits = baselineSchemas.CloudAppDataLimits as { properties: Record<string, unknown>; required: string[] };
  expect(limits.required).not.toContain('transaction');
  expect(limits.properties.transaction).toMatchObject({
    type: 'object', additionalProperties: false, required: ['maxItems', 'maxBodyBytes', 'timeoutMs'],
    properties: { maxItems: { type: 'integer', minimum: 1 }, maxBodyBytes: { type: 'integer', minimum: 1 }, timeoutMs: { type: 'integer', minimum: 1 } },
  });
  // Only the reviewed optional capability is excluded from the pinned baseline.
  delete limits.properties.transaction;
  const result = baselineSchemas.Result as { properties: Record<string, unknown>; required: string[] };
  expect(result.required).not.toContain('transactionTime');
  expect(result.properties.transactionTime).toMatchObject({ type: 'integer' });
  delete result.properties.transactionTime;
  const resultBinding = baselineSchemas.UnsV2ResultBinding as { properties: Record<string, unknown>; required: string[] };
  expect(resultBinding.required).not.toContain('format');
  expect(resultBinding.properties.format).toMatchObject({ type: 'string', enum: ['iso8601'] });
  delete resultBinding.properties.format;
  const baselineAppContext = baselineSchemas.AppContext as typeof appContext;
  delete baselineAppContext.properties.dataState;
  baselineAppContext.required = baselineAppContext.required.filter(name => name !== 'dataState');
  const baselineOperations = structuredClone(operations);
  const declaration = baselineSchemas.CloudAppCollectionDeclaration as {
    properties: Record<string, unknown>; required: string[];
  };
  expect(declaration.properties.directoryPath).toMatchObject({
    type: 'array', minItems: 1, maxItems: 16,
    items: { type: 'string', minLength: 1, maxLength: 63 },
  });
  expect(declaration.required).not.toContain('directoryPath');
  delete declaration.properties.directoryPath;
  const ensure = baselineOperations.appCollectionsEnsure;
  const ensureRequest = baselineSchemas.CloudAppCollectionsEnsureReq as {
    properties: { collections: { maxItems: number } };
  };
  // Explicitly allow only the reviewed App declaration capacity increase.
  expect(ensureRequest.properties.collections.maxItems).toBe(128);
  ensureRequest.properties.collections.maxItems = 64;
  expect(ensure.description).toContain('New aliases require directoryPath:');
  expect(ensure.description).toContain('Existing aliases keep their current location');
  expect(ensure.description).toContain('never invent a hierarchy');
  ensure.description = ensure.description.split(' New aliases require directoryPath:')[0];
  expect(ensure.example.collections[0].directoryPath).toEqual(['示例工厂', '生产车间']);
  delete ensure.example.collections[0].directoryPath;
  expect(baselineOperations.metadataDeleteOne.description).toBe('软删除将对象移入回收站；删除目录时原子回收整棵有效子树。引用不阻止删除，引用方配置和 Record/Sample 保留；回收期间历史数据按既有授权可读，禁止写入。');
  baselineOperations.metadataDeleteOne.description = '软删除有效对象，执行引用和子节点校验，不级联清除 Record/Sample。';
  expect(baselineOperations.appStreamAccessList.resource).toBe('stream');
  baselineOperations.appStreamAccessList.resource = 'control';
  const access = baselineSchemas.CloudAppStreamAccessItem as {
    properties: {blockedReasons: {items: {enum: string[]}; description: string}};
  };
  const reasons = access.properties.blockedReasons.items.enum;
  expect(reasons.filter(reason => reason === 'app_stream_ceiling')).toHaveLength(1);
  expect(reasons).not.toContain('app_control_ceiling');
  const executionReasons = ['execution_identity_denied', 'execution_identity_unavailable',
    'execution_identity_mismatch', 'runtime_unavailable', 'source_binding_unavailable'];
  for (const reason of executionReasons) expect(reasons.filter(value => value === reason)).toHaveLength(1);
  expect(access.properties.blockedReasons.description).toContain('deployer_unavailable 仅兼容旧服务');
  access.properties.blockedReasons.items.enum = reasons.filter(reason => !executionReasons.includes(reason)).map(reason =>
    reason === 'app_stream_ceiling' ? 'app_control_ceiling' : reason);
  access.properties.blockedReasons.description = '当前不可用的原因；app_stream_ceiling 表示工作区套餐不含该动作（App 本身固定拥有 Stream 请求能力，没有按 App 的上限配置）。';
  // App 平台能力保持 11 项，已有集合授权使用当前管理主体的权限。
  const platformPermissions = appContext.properties.platformPermissions as unknown as { items: { enum: string[] }; maxItems: number };
  expect(platformPermissions.items.enum).toEqual(['openapi.base', 'platform.users.read', 'notifications.send', 'asset.file.upload',
    'asset.file.download', 'asset.file.delete', 'stream.requests.read', 'stream.requests.invoke', 'stream.requests.write',
    'stream.messages.publish', 'stream.messages.subscribe']);
  expect(platformPermissions.maxItems).toBe(11);
  expect(operations.appDataPolicyUpdate.description).toContain("system key's current permissions");
  expect(operations.appDataPolicyUpdate.description).toContain('Runtime App credentials cannot manage grants');
  for (const name of ['appDataPolicyGet', 'appDataPolicyUpdate']) {
    expect(operations[name].permissionAnyOf).toEqual(['uns.write', 'workspace.api.manage']);
  }
  const digest = createHash('sha256').update(JSON.stringify(canonical({ operations: baselineOperations, schemas: baselineSchemas }))).digest('hex');
  // Explicitly checked directory declarations above; unrelated Namespace operations stay pinned.
  // Re-pinned for Backend c63783eb4. The digest covers the Namespace operations and their reachable schemas only (the two Edge
  // operations are not part of it); what moved is the base merge: reworded appCollectionsArchive/Restore and metadataDelete*/Restore/
  // BulkWrite descriptions, and name, directoryPath (required), description and ownerAppId on the appCollectionsList item.
  // Re-pinned again for Backend 8780ce2d6 (base 2f79a4f87): the only reachable change is three more ensure schema-note reasons
  // (DIRECTORY_PATH_NOT_APPLIED, TTL_RETAINED, OWNER_APP_TRASHED on CloudAppCollectionSchemaNote, Backend 5d6ae2834).
  // Re-pinned for Backend b6347c688 (app-data-rule-retirement/1): the per-employee rule schemas and the App create hint are gone
  // (four fewer reachable schemas), the rule fields leave the App data policy and the change event, notifications.read leaves
  // AppContext.platformPermissions, and the ensure / recordGet descriptions drop the per-employee wording. From the base: reworded
  // UnsV2FieldOperation.path and a kind description on the generic metadata requests.
  // Re-pinned for Backend 1e6b2d7b6 (app-key-model/1): no reachable schema added or removed; AppContext.platformPermissions is the
  // fixed 11 (stream.messages.publish / subscribe added, new description), appDataPolicyUpdate describes the Owner/Admin-only
  // grant additions, and CloudAppStreamAccessItem.blockedReasons gains a description (app_stream_ceiling = the workspace plan).
  // 本次只更新 App 授权描述及两个管理操作的现有治理权限备选，结构不变。
  // Re-pinned for reviewed SDK 134a265 preview overlays: no operation changed.
  // Eight existing schemas add JSON-string bindings, transaction capacity,
  // string patterns, ordered first, JSON text, lookup variables/budgets and union.
  // Re-pinned for committed Backend 02e63badee: the nine read-limit overlay schemas
  // remove fixed IN/get/batch counts and aggregate batch-byte limits, document zero
  // capability dimensions and expose the already-enforced logical/filter budgets.
  // Operation identities and schema membership are unchanged. The read-limits test
  // asserts these deltas; the entire reachable graph stays pinned for future changes.
  // Re-pinned for committed Backend da46d04904: only UnsV2PipelinePage.size loses
  // maximum: 200 and gains the response/timeout/offset-budget description.
  // The aggregate page test verifies the size contract; no graph membership changed.
  // Re-pinned for committed Backend a7af6aaa6: PipelineExpression adds scalar $in,
  // and PipelineStage documents lookup's actual per-input byte budget in place of
  // fixed row counts. No operations or reachable schemas were added or removed.
  // Re-pinned for committed Backend 1b208eeaf3: SampleAggregateReq gains series,
  // PipelineAccumulator gains $last and standard deviations, and PipelineStage
  // documents the new accumulators. Operations and schema membership are unchanged.
  // SDK #108 synced the aggregate explain request and response from Backend b9553f824f.
  // No other reachable schema or operation changed; record-explain.test.ts covers both result shapes.
  // Re-pinned for committed Backend af1c83078 (scope app-collection-faces): ensure declarations gain access and
  // expectedRevision, the ensure and context requests gain face, ensure results gain logicalId / face / access /
  // permissionLevel, the eight statuses and changes / confirmation / incompatibility; AppContext gains unavailable and
  // each collection logicalId / face / permissionLevel / previewReadsPublished / publishState instead of ownerAppId,
  // plus the auto-index fields upstream already serves there (autoIndexes, slowShapes, IndexState.managedBy). Grants
  // are two levels with previewReadsPublished. 15 reachable schemas were added; no operation was added or removed.
  type Props = { properties: Record<string, { enum?: unknown[] }> };
  expect((schemas.CloudAppCollectionDeclaration as Props).properties.access.enum).toEqual(['read', 'readwrite']);
  expect((schemas.CloudAppCollectionEnsureResult as Props).properties.status.enum).toEqual(
    ['created', 'activated', 'widened', 'unchanged', 'verified', 'incompatible', 'unbound', 'needsConfirmation']);
  expect((schemas.AppCollectionContext as Props).properties).not.toHaveProperty('ownerAppId');
  expect((schemas.AppCollectionContext as Props).properties.face.enum).toEqual(['draft', 'published']);
  expect((schemas.CloudAppDataGrant as Props).properties.permissionLevel.enum).toEqual(['read', 'readwrite']);
  expect((schemas.CloudAppDataGrant as Props).properties).not.toHaveProperty('devWritable');
  // The branch and scoped-batch overlays replace only the two pipeline schemas
  // and the Record batch request, plus its new optional scope schema.
  const scope = schemas.CloudRecordBatchScope as { required: string[]; properties: Record<string, unknown> };
  expect(scope.required).toEqual(['idsFrom', 'requireEmpty', 'minIds', 'maxIds']);
  for (const bound of ['minIds', 'maxIds']) {
    expect(scope.properties[bound]).toEqual({ type: 'integer', minimum: 1, maximum: 200 });
  }
  expect(digest).toBe('1107e186a91c8be0d92eb3995e17df89dd6d88bda1c0576c58903c34d195f5e7');
});
