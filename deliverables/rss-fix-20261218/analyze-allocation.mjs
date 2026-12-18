import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2];
const out = process.argv[3];
if (!file) throw new Error('usage: node analyze-allocation.mjs <profile> [out.json]');
const profile = JSON.parse(readFileSync(file, 'utf8'));
const nodes = new Map();
function walk(node, parent = null) {
  nodes.set(node.id, { frame: node.callFrame, parent });
  for (const child of node.children ?? []) walk(child, node.id);
}
walk(profile.head);

const aggregate = new Map();
const byParent = new Map();
let total = 0;
for (const sample of profile.samples ?? []) {
  const node = nodes.get(sample.nodeId);
  if (!node) continue;
  total += sample.size;
  const frame = node.frame;
  const shortUrl = (frame.url || '').replace(/^.*\/(m1|node)\//, '$1/');
  const name = `${frame.functionName || '(anonymous)'} @ ${shortUrl}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
  const item = aggregate.get(name) ?? { function: name, selfSize: 0, samples: 0 };
  item.selfSize += sample.size;
  item.samples += 1;
  aggregate.set(name, item);
  const parent = nodes.get(node.parent)?.frame;
  if (parent) {
    const parentName = `${parent.functionName || '(anonymous)'} @ ${(parent.url || '').replace(/^.*\/(m1|node)\//, '$1/')}:${parent.lineNumber + 1}`;
    byParent.set(parentName, (byParent.get(parentName) ?? 0) + sample.size);
  }
}
const rows = [...aggregate.values()].map((item) => ({
  ...item,
  selfMiB: Number((item.selfSize / 1048576).toFixed(2)),
  percent: Number((item.selfSize / total * 100).toFixed(2))
})).sort((a, b) => b.selfSize - a.selfSize);
const parents = [...byParent.entries()].map(([name, size]) => ({
  function: name,
  selfMiB: Number((size / 1048576).toFixed(2)),
  percent: Number((size / total * 100).toFixed(2))
})).sort((a, b) => b.selfMiB - a.selfMiB);
const needles = ['stableJson', 'JSON.stringify', 'sha256', 'materialFor', 'sessionMaterial', 'audit.mjs', 'server.mjs', 'session.mjs', 'exporter.mjs', 'queue.mjs', 'runner.mjs'];
const relevant = rows.filter((row) => needles.some((needle) => row.function.includes(needle)));
const result = {
  sampleCount: profile.samples?.length ?? 0,
  nodeCount: nodes.size,
  sampledSelfBytes: total,
  sampledSelfMiB: Number((total / 1048576).toFixed(2)),
  topFunctions: rows.slice(0, 50),
  relevantFunctions: relevant.slice(0, 100),
  topImmediateParents: parents.slice(0, 40),
  note: 'V8 allocation sampling estimates sampled allocation bytes at leaf frames; not retained heap and not causal proof. includeObjectsCollectedByMajorGC/MinorGC=true.'
};
if (out) writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
