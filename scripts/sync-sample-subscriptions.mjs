import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const [backend, ref] = process.argv.slice(2);
assert.ok(backend && ref, 'Usage: sync-sample-subscriptions.mjs <backend> <commit|--worktree>');
const git = (...args) => execFileSync('git', ['-C', backend, ...args], { maxBuffer: 64 << 20 });
const preview = ref === '--worktree';
const revision = git('rev-parse', `${preview ? 'HEAD' : ref}^{commit}`).toString().trim();
const upstream = path => preview ? readFileSync(resolve(backend, path)) : git('show', `${revision}:${path}`);
const local = path => readFileSync(resolve(root, path));
const digest = value => createHash('sha256').update(value).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const specs = [
  ['sampleSubscriptionCreate', '/uns/sample-subscriptions', 'post'],
  ['sampleSubscriptionGet', '/uns/sample-subscriptions:get', 'post'],
  ['sampleSubscriptionRegister', '/uns/sample-subscriptions:register', 'post'],
  ['sampleSubscriptionUnregister', '/uns/sample-subscriptions:unregister', 'post'],
  ['sampleSubscriptionDelete', '/uns/sample-subscriptions:delete', 'post'],
  ['sampleSubscribe', '/uns/samples:subscribe', 'get'],
];
const scope = 'sample-subscriptions';
const lock = JSON.parse(local('contracts/upstream.json'));
const provenance = JSON.parse(local('contracts/uns-v2/provenance.json'));
assert.deepEqual(provenance.schemaUpdates || [], lock.schemaUpdates || [], 'Incremental schema provenance differs');
const previous = provenance.schemaUpdates?.find(item => item.scope === scope);
assert.ok(!previous || provenance.schemaUpdates.at(-1) === previous, 'Resync later overlays before replacing a nonterminal overlay');
const update = {scope, repository:'FREEZONEX/Tier0-Backend', revision, sourceKind:preview?'working-tree-preview':'committed', inputs:{}, operations:specs.map(([name])=>name), schemas:[], paths:specs.map(([, path])=>path)};
const paths = {
  'contracts/uns-v2/contract.json': 'service/unssvr/internal/domain/unsv2/contract_generated.go',
  'contracts/uns-v2/manifest.json': 'share/unscontract/manifest.json',
  'contracts/openapi-v2.source.json': 'service/gwsvr/internal/handler/openapi/v2/unsv2/swagger_generated.json',
  'contracts/uns-v2/registry_generated.go': 'share/unscontract/registry_generated.go',
};
const outputs = new Map(), schemas = new Set();
function mergeSchemas(current, incoming, roots, replaceable) {
  const pending = [...roots], seen = new Set();
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.$ref?.startsWith('#/components/schemas/')) pending.push(value.$ref.split('/').at(-1));
    Object.values(value).forEach(visit);
  }
  while (pending.length) {
    const item = pending.pop();
    if (typeof item !== 'string') { visit(item); continue; }
    if (seen.has(item)) continue;
    seen.add(item);
    assert.ok(incoming[item], `Missing Backend schema ${item}`);
    if (current[item] && !replaceable.has(item)) assert.deepEqual(current[item], incoming[item], `Shared schema ${item} differs`);
    else { current[item] = structuredClone(incoming[item]); schemas.add(item); }
    visit(incoming[item]);
  }
}
for (const [path, sourcePath] of Object.entries(paths)) {
  const before = local(path), raw = upstream(sourcePath);
  assert.equal(digest(before), lock.inputs[path].sha256, `Unsynced input ${path}`);
  let after;
  if (path.endsWith('.go')) {
    let text = before.toString();
    for (const [name] of specs) {
      const rows = raw.toString().split('\n').filter(line => line.includes(`{Name: "${name}"`));
      assert.equal(rows.length, 1, `Backend registry must define ${name} once`);
      text = text.split('\n').filter(line => !line.includes(`{Name: "${name}"`)).join('\n');
      assert.ok(/\n}\s*$/.test(text), 'Unexpected registry shape');
      text = text.replace(/\n}(\s*)$/, `\n${rows[0].replace(/\r$/, '')}\n}$1`);
    }
    after = Buffer.from(text);
  } else {
    const current = JSON.parse(before);
    const incoming = path.endsWith('/contract.json')
      ? JSON.parse(JSON.parse(raw.toString().match(/^const ContractJSON = ("(?:\\[\s\S]|[^"\\])*")\r?$/m)[1]))
      : JSON.parse(raw);
    const replaceable = new Set(previous?.schemas ?? []);
    for (const [name, route, method] of specs) {
      if (path.endsWith('openapi-v2.source.json')) {
        const item = incoming.paths[route];
        assert.ok(item?.[method] && Object.keys(item).length === 1, `Missing Backend route ${route}`);
        current.paths[route] = structuredClone(item);
        mergeSchemas(current.components.schemas, incoming.components.schemas, [item], replaceable);
      } else {
        const matches = incoming.operations.filter(item => item.name === name);
        assert.equal(matches.length, 1);
        const operation = matches[0];
        assert.equal(operation.appAllowed, true);
        assert.equal(operation.permission, 'uns.read');
        assert.equal(operation.method.toLowerCase(), method);
        assert.equal(operation.suffix, route);
        current.operations = [...current.operations.filter(item => item.name !== name), structuredClone(operation)];
        mergeSchemas(current.schemas, incoming.schemas, [operation.request, operation.response], replaceable);
        if (incoming.cloudContractRevision) update.sourceContractRevision = incoming.cloudContractRevision;
      }
    }
    after = path.endsWith('/contract.json') ? Buffer.from(JSON.stringify(current) + '\n') : json(current);
  }
  outputs.set(path, after);
  update.inputs[path] = {path:sourcePath, sourceSHA256:digest(raw), baseSHA256:previous?.inputs[path]?.baseSHA256 ?? digest(before), resultSHA256:digest(after)};
  lock.inputs[path] = {...lock.inputs[path], sha256:digest(after)};
}
update.schemas = [...schemas].sort();
const updates = (provenance.schemaUpdates || []).filter(item => item.scope !== scope);
updates.push(update);
provenance.schemaUpdates = updates;
lock.schemaUpdates = updates;
provenance.sourceDerivedContractSHA256 = digest(outputs.get('contracts/uns-v2/contract.json'));
outputs.set('contracts/upstream.json', json(lock));
outputs.set('contracts/uns-v2/provenance.json', json(provenance));
for (const [path, data] of outputs) writeFileSync(resolve(root, path), data);
console.log(`Synced Sample subscriptions at ${revision} (${update.sourceKind}); ${schemas.size} schemas, prior overlays retained.`);
