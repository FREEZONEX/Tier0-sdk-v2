import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const [backend, ref] = process.argv.slice(2);
assert.ok(backend && ref, 'Usage: sync-sample-policy.mjs <backend> <commit|--worktree>');
const git = (...args) => execFileSync('git', ['-C', backend, ...args], {maxBuffer:64 << 20});
const preview = ref === '--worktree';
const revision = git('rev-parse', `${preview ? 'HEAD' : ref}^{commit}`).toString().trim();
const upstream = path => preview ? readFileSync(resolve(backend, path)) : git('show', `${revision}:${path}`);
const local = path => readFileSync(resolve(root, path));
const hash = data => createHash('sha256').update(data).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const names = ['SamplePolicy', 'SampleRealtimePolicy', 'SamplePersistencePolicy'];
const scope = 'sample-policy';
const lock = JSON.parse(local('contracts/upstream.json'));
const provenance = JSON.parse(local('contracts/uns-v2/provenance.json'));
assert.deepEqual(provenance.schemaUpdates || [], lock.schemaUpdates || [], 'Incremental schema provenance differs');
const previous = provenance.schemaUpdates?.find(item => item.scope === scope);
assert.ok(!previous || provenance.schemaUpdates.at(-1) === previous, 'Resync later overlays before replacing a nonterminal overlay');
const update = {scope, repository:'FREEZONEX/Tier0-Backend', revision, sourceKind:preview?'working-tree-preview':'committed', inputs:{}, schemas:['MetadataCollectionInput', ...names]};
const paths = {
  'contracts/uns-v2/contract.json': 'service/unssvr/internal/domain/unsv2/contract_generated.go',
  'contracts/uns-v2/manifest.json': 'share/unscontract/manifest.json',
  'contracts/openapi-v2.source.json': 'service/gwsvr/internal/handler/openapi/v2/unsv2/swagger_generated.json',
};
const outputs = new Map();
for (const [path, sourcePath] of Object.entries(paths)) {
  const before = local(path), raw = upstream(sourcePath);
  assert.equal(hash(before), lock.inputs[path].sha256, `Unsynced input ${path}`);
  const current = JSON.parse(before);
  const incoming = path.endsWith('/contract.json')
    ? JSON.parse(JSON.parse(raw.toString().match(/^const ContractJSON = ("(?:\\[\s\S]|[^"\\])*")\r?$/m)[1]))
    : JSON.parse(raw);
  const target = current.schemas ?? current.components.schemas;
  const source = incoming.schemas ?? incoming.components.schemas;
  const input = source.MetadataCollectionInput;
  assert.deepEqual(input?.properties?.samplePolicy, {$ref:'#/components/schemas/SamplePolicy'});
  assert.ok(target.MetadataCollectionInput?.properties, `Missing Collection input in ${path}`);
  const existing = target.MetadataCollectionInput.properties.samplePolicy;
  if (existing) assert.deepEqual(existing, input.properties.samplePolicy, `Conflicting Sample policy in ${path}`);
  target.MetadataCollectionInput.properties.samplePolicy = structuredClone(input.properties.samplePolicy);
  for (const name of names) {
    assert.ok(source[name], `Missing ${name} in ${path}`);
    if (target[name] && !previous?.schemas?.includes(name)) assert.deepEqual(target[name], source[name], `Conflicting schema ${name}`);
    target[name] = structuredClone(source[name]);
  }
  const after = path.endsWith('/contract.json') ? Buffer.from(JSON.stringify(current) + '\n') : json(current);
  outputs.set(path, after);
  update.inputs[path] = {path:sourcePath, sourceSHA256:hash(raw), baseSHA256:previous?.inputs[path]?.baseSHA256 ?? hash(before), resultSHA256:hash(after)};
  lock.inputs[path] = {...lock.inputs[path], sha256:hash(after)};
}
const updates = (provenance.schemaUpdates || []).filter(item => item.scope !== scope);
updates.push(update);
lock.schemaUpdates = updates;
provenance.schemaUpdates = updates;
provenance.sourceDerivedContractSHA256 = hash(outputs.get('contracts/uns-v2/contract.json'));
outputs.set('contracts/upstream.json', json(lock));
outputs.set('contracts/uns-v2/provenance.json', json(provenance));
for (const [path, data] of outputs) writeFileSync(resolve(root, path), data);
console.log(`Synced Sample policy at ${revision} (${update.sourceKind}); prior contract fields retained.`);
