// Read-only check against Gnosis mainnet (no keys, nothing is signed or sent).
import assert from 'node:assert/strict';
import { createPublicClient, http, parseAbiItem } from 'viem';
import { gnosis } from 'viem/chains';
import { CirclesRpc } from '@aboutcircles/sdk-rpc';
import { HUB, annotationText, streamedAmount } from '../src/core.js';
import { buildTransfer, buildBatch, dryRun, simulateCalls } from '../src/chain.js';

const NOTE = 'showup:feedfacecafebeef:feedfacecafebeeffeedfacecafebeef';
const client = createPublicClient({ chain: gnosis, transport: http('https://rpc.aboutcircles.com/') });
const rpc = new CirclesRpc('https://rpc.aboutcircles.com/');
const head = await client.getBlockNumber();
const event = parseAbiItem('event StreamCompleted(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] amounts)');
const logs = [];
// Small ranges: the node cuts long answers short without an error.
for (let end = head - 95_000n; end <= head; end += 5000n) {
  logs.push(...await client.getLogs({ address: HUB, fromBlock: end - 4999n, toBlock: end, event }));
}
console.log('recent streams:', logs.length);

// 1) indexer annotation rows line up with Hub events
let matched = 0;
let checked = 0;
for (const to of [...new Set(logs.map((l) => l.args.to).reverse())].slice(0, 120)) {
  const page = await rpc.transaction.getTransferData(to, 'received', null, null, null, 10);
  for (const r of page.results) {
    if (!annotationText(r.data) || r.from === r.to) continue;
    checked++;
    const amt = streamedAmount(await client.getTransactionReceipt({ hash: r.transactionHash }), r.from, r.to);
    if (!amt) continue;
    console.log('annotated transfer verified from chain:', r.transactionHash, 'atto', String(amt));
    matched++;
    break;
  }
  if (matched >= 2) break;
}
console.log('annotated rows checked:', checked);
console.log('annotation<->event matches:', matched);

// 2) build a real payment for an existing payer/payee pair and run all its calls on a copy of the chain state
let simulated = 0;
// One log per payer/payee pair, newest first: accounts paying themselves can fill the last hundred events.
const pairs = new Map(logs.filter((l) => l.args.from !== l.args.to).map((l) => [`${l.args.from}>${l.args.to}`, l.args]));
for (const { from, to } of [...pairs.values()].reverse().slice(0, 40)) {
  try {
    const txs = await buildTransfer(from, to, 10n ** 16n, NOTE);
    assert.ok(txs.some((t) => t.data.includes(Buffer.from(NOTE).toString('hex'))), 'the note travels with the payment');
    const arrives = await dryRun(from, to, txs);
    if (arrives !== 10n ** 16n) { console.log('pair skipped: the dry run says', String(arrives), 'would arrive'); continue; }
    console.log('simulated payment OK in', txs.length, 'call(s)');
    simulated++;
    break;
  } catch (e) {
    if (e instanceof assert.AssertionError) throw e;
    console.log('pair skipped:', (e.shortMessage || e.message).split('\n')[0].slice(0, 120));
  }
}
console.log('simulations:', simulated);

// 3) several returns from one account in one confirmation, simulated together with eth_simulateV1
let batched = 0;
const senders = Map.groupBy(logs.filter((l) => l.args.from !== l.args.to), (l) => l.args.from);
const everyone = [...new Set(logs.flatMap((l) => [l.args.from, l.args.to]))];
for (const from of [...senders.keys()].slice(0, 12)) {
  const items = everyone.filter((a) => a !== from).slice(0, 10).map((to, i) => ({ to, amount: 10n ** 16n, note: `showback:feedfacecafebeef:${String(i).padStart(32, '0')}` }));
  const plan = await buildBatch(from, items);
  if (plan.items.length < 2) continue;
  const results = await simulateCalls(from, plan.txs);
  assert.ok(results.every((r) => r.ok));
  for (const i of plan.items) assert.ok(streamedAmount({ status: 'success', logs: results.flatMap((r) => r.logs) }, from, i.to) >= i.amount);
  console.log('batch simulated OK:', plan.items.length, 'of', items.length, 'transfers in', plan.txs.length, 'calls');
  batched++;
  break;
}
assert.ok(matched && simulated && batched);
