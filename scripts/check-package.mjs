import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { assertNoRetiredControls, retiredControlOperations, retiredControlSchemas } from './retired-controls.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const npm = process.env.npm_execpath ?? resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
if (!existsSync(npm)) throw new Error('Run this check through npm run check');
const run = (args, cwd = root) => execFileSync(process.execPath, args, { cwd, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
mkdirSync(resolve(root, '.tmp'), { recursive: true });
const consumer = mkdtempSync(resolve(root, '.tmp/package-check-'));
const [archive] = JSON.parse(run([npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', consumer]));
const files = new Set(archive.files.map(file => file.path));
for (const path of ['dist/esm/index.js', 'dist/cjs/index.js', 'dist/esm/index.d.ts', 'README.md', 'LICENSE', 'NOTICE.md']) {
  if (!files.has(path)) throw new Error(`Missing package file: ${path}`);
}
for (const path of files) if (/(^|\/)(node_modules|\.env|contracts|\.git|\.tmp)(\/|$)/.test(path)) throw new Error(`Unexpected package file: ${path}`);
writeFileSync(resolve(consumer, 'package.json'), JSON.stringify({ name: 'sdk-package-consumer', private: true, type: 'module' }));
run([npm, 'install', '--engine-strict', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps', resolve(consumer, archive.filename)], consumer);
const installed = resolve(consumer, 'node_modules/@tier0/sdk-v2');
for (const path of files) {
  if (path.startsWith('dist/') && /\.(?:js|d\.ts)$/.test(path)) {
    assertNoRetiredControls(readFileSync(resolve(installed, path), 'utf8'), path);
  }
  if (path.endsWith('.js.map')) {
    const map = JSON.parse(readFileSync(resolve(installed, path), 'utf8'));
    if (!map.sourcesContent?.length || map.sourcesContent.some(source => typeof source !== 'string')) throw new Error(`Unusable packed source map: ${path}`);
  }
  if (path.endsWith('.d.ts.map')) throw new Error(`Declaration map points outside the package: ${path}`);
}
run(['scripts/check-skills.mjs', installed]);
run(['scripts/check-skill-examples.mjs', installed]);
const pkg = JSON.parse(readFileSync(resolve(installed, 'package.json'), 'utf8'));
if (Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies }).includes('@tier0/sdk')) throw new Error('Retired SDK dependency leaked');
for (const [path, entry] of Object.entries(pkg.exports)) {
  if (typeof entry === 'string') continue;
  for (const mode of ['import', 'require']) {
    for (const file of Object.values(entry[mode])) if (!existsSync(resolve(installed, file))) throw new Error(`Missing ${mode} export: ${file}`);
    const specifier = '@tier0/sdk-v2' + (path === '.' ? '' : path.slice(1));
    run(mode === 'import' ? ['--input-type=module', '-e', `await import(${JSON.stringify(specifier)})`] : ['-e', `require(${JSON.stringify(specifier)})`], consumer);
  }
}
run(['--input-type=module', '-e', `
  import { createClient, createUnsV2Client, UNS_V2_OPERATIONS, UNS_V2_CONTRACT_PROVENANCE } from '@tier0/sdk-v2';
  import * as sdk from '@tier0/sdk-v2';
  const client = createClient({ apiHost: 'https://fixture.invalid' });
  if ('getCurrentProjectId' in sdk || 'flow' in client || 'launchpad' in client.api) throw new Error('Legacy API leaked');
  const operations = Object.keys(UNS_V2_OPERATIONS);
  const raw = createUnsV2Client();
  if (${JSON.stringify(retiredControlOperations)}.some(name => name in raw || name in UNS_V2_OPERATIONS)) throw new Error('Retired Controls raw operation leaked');
  if (operations.length !== UNS_V2_CONTRACT_PROVENANCE.publicOperationCount || operations.some(name => typeof raw[name] !== 'function')) throw new Error('Missing generated operations');
  if (typeof client.uns.metadataFind !== 'function' || typeof client.uns.metadataBulkWrite !== 'function' || typeof client.uns.metadataPurge !== 'function') throw new Error('Missing metadata operations');
  if ('collectionCreate' in client.uns || 'metaBatchExecute' in client.uns) throw new Error('Retired metadata routes leaked');
  if ('sourceList' in client.uns || 'streamProgramDeploy' in client.uns || 'controlInvoke' in client.uns) throw new Error('Mixed domain entrypoints');
  if ('list' in client.source || 'get' in client.stream.programs || 'nodes' in client.agent || 'controls' in client.api || 'controls' in client || 'ControlError' in sdk || 'ControlResultUnknownError' in sdk) throw new Error('Retired facade aliases leaked');
  if (['sourceList', 'streamProgramCreate', 'recordInsertMany', 'recordDistinct', 'metadataFindOne'].some(name => name in raw)) throw new Error('Retired raw operations leaked');
  if ('runtime' in client.stream || 'streamRuntimeCapabilitiesGet' in raw || 'streamRuntimeCapabilitiesGet' in UNS_V2_OPERATIONS) throw new Error('Retired readiness probe leaked');
  if (['appStreamPolicyGet', 'appStreamPolicyUpdate'].some(name => name in raw || name in client.uns || name in UNS_V2_OPERATIONS)) throw new Error('Retired App platform policy leaked');
  if (typeof client.source.documents.get !== 'function' || typeof client.stream.programs.deploy !== 'function') throw new Error('Missing domain entrypoints');
`], consumer);
for (const ext of ['mts', 'cts']) writeFileSync(resolve(consumer, `consumer.${ext}`), `
import { createClient, type Tier0Client, type SourceDefinition, type UnsV2Request, type CheckFeishuReadinessInput, type FeishuReadinessResult, type FeishuRecipientReadiness } from '@tier0/sdk-v2';
const namedCollection: UnsV2Request<'appCollectionsEnsure'> = { collections: [{ alias: 'orders', name: '生产工单', recordSchema: { type: 'object' } }] };
// @ts-expect-error The installed low-level declaration requires name independently of alias.
const unnamedCollection: UnsV2Request<'appCollectionsEnsure'> = { collections: [{ alias: 'orders', recordSchema: { type: 'object' } }] };
// @ts-expect-error displayName is not a supported compatibility field.
const displayNameCollection: UnsV2Request<'appCollectionsEnsure'> = { collections: [{ alias: 'orders', name: '生产工单', displayName: '工单', recordSchema: { type: 'object' } }] };
void [namedCollection, unnamedCollection, displayNameCollection];
import { client as appClient, StreamRequestResultUnknownError, type StreamMessage } from '@tier0/sdk-v2';
import { StreamRequestsClient, StreamMessagesClient } from '@tier0/sdk-v2/streams';
const request = appClient.streams.requests.use<{ code: string }, { accepted: boolean }>({ code: 'orders.approve' });
const invocation: Promise<boolean> = request.invoke({ code: 'A' }, { idempotencyKey: 'intent-1' }).then(result => result.result.accepted);
const subscription = appClient.streams.messages.use<{ code: string }>({ topic: 'orders/accepted' }).subscribe((message: StreamMessage<{ code: string }>) => { void message.payload.code; });
void [invocation, subscription, StreamRequestsClient, StreamMessagesClient, StreamRequestResultUnknownError];
${[...retiredControlSchemas, 'ControlJSON', 'PublicControl', 'ControlDiscoverOptions', 'ControlDiscoverResponse',
  'ControlTransportConfig', 'CloudClientConfig', 'ControlInvokeOptions', 'ControlInvokeResponse', 'ControlErrorInfo',
  'ControlError', 'ControlResultUnknownError', 'ControlHandle', 'ControlsClient', 'controls', 'DEFAULT_CONTROL_TRANSPORT_TIMEOUT_MS'].map(name =>
  `// @ts-expect-error Retired public declaration must not be exported.\nimport type { ${name} } from '@tier0/sdk-v2';`).join('\n')}
import { Tier0MQClient, appTopic } from '@tier0/sdk-v2/mq';
const namespacedTopic: string = appTopic('alarms/#');
void namespacedTopic;
import { createSourceClient } from '@tier0/sdk-v2/source';
import { createStreamClient } from '@tier0/sdk-v2/stream';
import { createDataClient, type Doc } from '@tier0/sdk-v2/data';
import { compileCollection, defineCollection, type Doc as DeclaredDoc } from '@tier0/sdk-v2/data/define';
import { z } from 'zod';
const orders = defineCollection({ alias: 'orders', name: '生产工单', schema: z.object({ code: z.string() }) });
const declared: DeclaredDoc<typeof orders> | undefined = undefined;
void declared;
void compileCollection(orders);
const order: Promise<Doc<typeof orders> | null> = createDataClient({ collections: [orders] }).collection(orders).findOne({ code: 'A' });
void order;
const handle = createDataClient({ collections: [orders] }).collection(orders);
const plainInsert: Promise<{ insertedId: string }> = handle.insertOne({ code: 'A' });
const insertSnapshot: Promise<{ insertedId: string; value: Doc<typeof orders> }> = handle.insertOne({ code: 'A' }, { returnDocument: 'after' });
void [plainInsert, insertSnapshot];
const nested = defineCollection({ alias: 'nested', name: '嵌套记录', schema: z.object({
  code: z.string(), customer: z.object({ name: z.string(), email: z.string() }),
  lines: z.array(z.object({ sku: z.string(), quantity: z.number() })),
}) });
const nestedHandle = createDataClient({ collections: [nested] }).collection(nested);
const input = { code: 'A', customer: { name: 'A', email: 'a@example.invalid' }, lines: [{ sku: 'A', quantity: 1 }] };
const fullSnapshot: Promise<{ insertedId: string; value: Doc<typeof nested> }> = nestedHandle.insertOne(input, { returnDocument: 'after' });
void fullSnapshot;
nestedHandle.insertOne(input, { returnDocument: 'after', projection: { 'customer.name': 1, 'lines.sku': 1 } }).then(result => {
  const revision: number = result.value._meta.revision;
  const id: string = result.value._id;
  // @ts-expect-error projected top-level fields may be missing
  const code: string = result.value.code;
  if (result.value.customer) {
    // @ts-expect-error nested fields remain optional after narrowing the parent
    const email: string = result.value.customer.email;
    void email;
  }
  if (result.value.lines?.[0]) {
    // @ts-expect-error nested fields in array elements may also be omitted
    const quantity: number = result.value.lines[0].quantity;
    void quantity;
  }
  void [revision, id, code];
});
const client: Tier0Client = createClient({ apiHost: 'https://fixture.invalid' });
// @ts-expect-error Retired facade has no alias.
client.controls;
// @ts-expect-error The App platform policy is retired (app-key-model/1).
client.uns.appStreamPolicyGet({ appId: 'app' });
client.uns.recordFind({ collectionId: 'orders' });
client.uns.recordInsertOne({ collectionId: 'orders', data: { code: 'A' }, returnDocument: 'after' });
client.uns.metadataFind({ kind: 'collection', filter: { _id: 'orders' } });
createSourceClient().documents.list({});
// @ts-expect-error Packed declarations must not recreate HTTP Push as a Source protocol.
const retiredPushProtocol: SourceDefinition['protocol'] = 'http_push';
// @ts-expect-error The packed Source list filter must also reject HTTP Push.
createSourceClient().documents.list({ protocol: 'http_push' });
void retiredPushProtocol;
// @ts-expect-error Packed Source documents must not restore the retired configuration selector.
createSourceClient().documents.create({ dryRun: true, document: { name: 'single-model', protocol: 'http-api', config: { configVersion: 2, endpoint: 'http://managed', role: 'server', options: {} } } });
// @ts-expect-error Packed native Stream scripts must not restore the retired interpreter selector.
createStreamClient().documents.validate({ document: { name: 'single-model', model: 'program', script: { code: 'module.exports=api=>{};', timeoutMs: 1000, sdkVersion: 'tier0-stream/v2' } } });
createStreamClient().programs.list({});
// @ts-expect-error The retired readiness probe cannot return through packed declarations.
createStreamClient().runtime.capabilities({});
client.mqttAuth.delete({ id: 9007199254740993n });
client.notifications.send({
  recipientUserId: '1',
  type: 'inbox',
  title: '包装机待维修',
  content: '请查看报修单详情。',
  idempotencyKey: 'packed-feishu-card-1',
  channels: ['web', 'mobile', 'feishu'],
  feishu: { title: '待维修', summary: '包装机 03 报修单已分派', buttonText: '查看工单', recordPath: '/orders/WX-1' },
});
client.notifications.get({ messageId: '1' }).then(receipt => {
  const attemptCount: number | bigint | undefined = receipt.channels[0]?.attemptCount;
  void attemptCount;
});
const readinessReq: CheckFeishuReadinessInput = { recipientUserIds: ['1'] };
client.notifications.checkFeishuReadiness(readinessReq).then((result: FeishuReadinessResult) => {
  const recipient: FeishuRecipientReadiness | undefined = result.recipients[0];
  const flags: [boolean, boolean, string, boolean | undefined] = [result.featureAvailable, result.workspaceReady, result.reason, recipient?.ready];
  void flags;
});
client.notifications.checkFeishuReadiness();
// @ts-expect-error Packed declarations require both summary and recordPath on feishu cards.
client.notifications.send({ recipientUserId: '1', type: 'inbox', title: 'x', content: 'x', idempotencyKey: 'x', channels: ['feishu'], feishu: { summary: 'only summary' } });
// @ts-expect-error Packed declarations must not accept desktop as a notification channel.
client.notifications.send({ recipientUserId: '1', type: 'inbox', title: 'x', content: 'x', idempotencyKey: 'x', channels: ['desktop'] });
// @ts-expect-error Retired low-level aliases cannot silently select a new operation.
client.uns.metadataFindOne({ kind: 'collection' });
// @ts-expect-error Native Source projections are retired.
client.source.list({});
// @ts-expect-error Stream creation uses documents.create({ program }) now.
client.stream.programs.create({});
handle.insertMany([{ code: 'A' }], { idempotencyKey: 'bulk-intent' });
handle.findOneAndUpdate({ code: 'A' }, { $set: { code: 'B' } });
handle.findOneAndReplace({ code: 'A' }, { code: 'B' });
handle.findOneAndDelete({ code: 'A' });
handle.distinct('code');
void Tier0MQClient;
`);
run([resolve(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck', '--module', 'NodeNext', '--target', 'ES2022', 'consumer.mts', 'consumer.cts'], consumer);
for (const subpath of ['', '/source', '/stream', '/streams', '/mq', '/react', '/vue', '/data/define']) {
  const result = await build({ absWorkingDir: consumer, stdin: { contents: `export * from '@tier0/sdk-v2${subpath}';`, resolveDir: consumer }, bundle: true, platform: 'browser', format: 'esm', write: false, metafile: true, logLevel: 'silent' });
  if (!subpath && Object.keys(result.metafile.inputs).some(path => /node_modules[\\/](mqtt|react|vue|zod)[\\/]|cloud-server|[\\/]data[\\/]/.test(path))) throw new Error('Root entry loads an optional browser/server dependency');
  if (subpath === '/data/define' && (Object.keys(result.metafile.inputs).some(path => /^node:|[\\/]data[\\/](context|bootstrap|call|client|collection|error)\.js$/.test(path)) ||
      result.outputFiles.some(file => file.text.includes('AsyncLocalStorage')))) throw new Error('@tier0/sdk-v2/data/define loads the server data runtime');
}
// The data layer is server-only: a browser bundle must fail on its Node built-ins instead of shipping it.
const dataBundle = await build({ absWorkingDir: consumer, stdin: { contents: `export * from '@tier0/sdk-v2/data';`, resolveDir: consumer }, bundle: true, platform: 'browser', format: 'esm', write: false, logLevel: 'silent' }).then(() => 'bundled', () => 'rejected');
if (dataBundle !== 'rejected') throw new Error('@tier0/sdk-v2/data must not bundle for the browser');
execFileSync(process.execPath, ['scripts/check-capability-package.mjs', consumer], { cwd: root, stdio: 'inherit' });
execFileSync(process.execPath, ['scripts/check-installed-tests.mjs', consumer], { cwd: root, stdio: 'inherit' });
console.log(`Verified packed ${pkg.name}@${pkg.version}: ESM/CJS runtime + declarations, browser bundles, server-only data entry, exports, bundled Skills and installed behavioral suite. Tarball: ${resolve(consumer, archive.filename)}`);
