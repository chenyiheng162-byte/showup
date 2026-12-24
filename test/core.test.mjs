import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeAbiParameters, encodeEventTopics, parseAbi, parseUnits } from 'viem';
import { encodeCrcV2TransferData } from '@aboutcircles/sdk-utils';
import * as c from '../src/core.js';

const crc = (x) => parseUnits(String(x), 18);
const ORG = '0x1111111111111111111111111111111111111111';
const A = '0x2222222222222222222222222222222222222222';
const B = '0x3333333333333333333333333333333333333333';
const abi = parseAbi(['event StreamCompleted(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] amounts)']);
const make = (o = {}) => c.makeEvent({ to: ORG, title: 'Dinner 🍲', place: 'Küche', start: 2_000_000_000, price: '5', cap: 2, deposit: true, nonce: 'abcdefabcdef', ...o });

/** A tiny fake chain: rows as the indexer returns them, receipts as the RPC returns them. */
function chain() {
  const receipts = new Map();
  const rows = [];
  let block = 0;
  const send = (from, to, amount, note, { status = 'success', address = c.HUB, tx, moved = amount, time } = {}) => {
    block++;
    const hash = tx ?? `0x${String(block).padStart(64, '0')}`;
    rows.push({ blockNumber: block, transactionIndex: 0, timestamp: time ?? 1000 + block, transactionHash: hash, from, to, data: encodeCrcV2TransferData([note], 1) });
    const log = { address, topics: encodeEventTopics({ abi, eventName: 'StreamCompleted', args: { operator: from, from, to } }), data: encodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], [[1n], [moved]]) };
    const old = receipts.get(hash);
    receipts.set(hash, { status, logs: [...(old?.logs ?? []), ...(moved ? [log] : [])] });
    return hash;
  };
  const list = (event) => c.buildGuestList(event, rows.filter((r) => r.to === event.to).reverse(), rows.filter((r) => r.from === event.to).reverse(), async (h) => receipts.get(h));
  return { send, list };
}
const states = (l) => l.map((g) => g.state);

test('event link round trip, both encodings', () => {
  const e = make();
  assert.deepEqual(c.decodeEvent(c.encodeEvent(e)), e);
  assert.deepEqual(c.decodeEvent(atob(c.encodeEvent(e)), true), e);
  const inner = new URL(new URL(c.hostLink('https://x.test/app/', e)).searchParams.get('url'));
  assert.deepEqual(c.decodeEvent(inner.searchParams.get('data')), e);
});

test('changing the price or the recipient in a link changes the event', () => {
  assert.notEqual(make({ price: '0.01' }).id, make().id);
  assert.notEqual(make({ to: A }).id, make().id);
});

test('damaged links are refused', () => {
  const raw = (patch) => btoa(JSON.stringify({ v: 1, to: ORG, p: '1', c: 1, s: 2e9, k: 'd', t: 'x', w: '', n: 'abcdefabcdef', ...patch }));
  assert.ok(c.decodeEvent(raw({})));
  for (const bad of [{ to: 'x' }, { p: '0' }, { p: 5 }, { p: '-1' }, { c: 0 }, { c: 301 }, { s: 1 }, { k: 'z' }, { t: '' }, { t: 'x'.repeat(61) }, { w: null }, { n: '' }, { v: 2 }]) {
    assert.equal(c.decodeEvent(raw(bad)), null, JSON.stringify(bad));
  }
  assert.equal(c.decodeEvent('%%%'), null);
});

test('form input is checked', () => {
  for (const bad of [{ title: ' ' }, { price: '0' }, { price: '1.234' }, { price: '-1' }, { price: '10001' }, { cap: 0 }, { cap: 1.5 }, { start: 5 }, { start: NaN }]) {
    assert.throws(() => make(bad), undefined, JSON.stringify(bad));
  }
});

test('payment makes a ticket, the door lets it in once', async () => {
  const e = make(); const s = c.newSecret(); const h = c.ticketHash(e.id, s); const ch = chain();
  ch.send(A, ORG, crc(5), c.payNote(e.id, h));
  const list = await ch.list(e);
  assert.deepEqual(states(list), ['valid']);
  assert.equal(c.checkTicket(c.ticketCode(e.id, s), e, list, {}).ok, true);
  assert.equal(c.checkTicket(c.ticketCode(e.id, s), e, list, { [h]: 1 }).code, 'again');
  assert.equal(c.checkTicket(c.ticketCode(e.id, h), e, list, {}).code, 'not-paid', 'the public hash is not a ticket');
  assert.equal(c.checkTicket(c.ticketCode(make({ title: 'Other' }).id, s), e, list, {}).code, 'other-event');
  assert.equal(c.checkTicket('https://example.com', e, list, {}).code, 'unknown');
});

test('fake notes, failed transactions and foreign contracts count for nothing', async () => {
  const e = make(); const ch = chain(); const n = () => c.payNote(e.id, c.ticketHash(e.id, c.newSecret()));
  ch.send(A, ORG, crc(5), n(), { moved: 0n });
  ch.send(A, ORG, crc(5), n(), { status: 'reverted' });
  ch.send(A, ORG, crc(5), n(), { address: B });
  ch.send(A, ORG, crc(5), `showup:${e.id}:nothex`);
  assert.deepEqual(await ch.list(e), []);
});

test('one payment cannot buy two tickets in one transaction', async () => {
  const e = make(); const ch = chain(); const n = () => c.payNote(e.id, c.ticketHash(e.id, c.newSecret()));
  const tx = ch.send(A, ORG, crc(5), n());
  ch.send(A, ORG, crc('0.01'), n(), { tx });
  assert.deepEqual(await ch.list(e), []);
});

test('chain order decides who gets the last place; a return frees it', async () => {
  const e = make(); const ch = chain(); const hs = [1, 2, 3].map(() => c.ticketHash(e.id, c.newSecret()));
  for (const h of hs) ch.send(A, ORG, crc(5), c.payNote(e.id, h));
  assert.deepEqual(states(await ch.list(e)), ['valid', 'valid', 'over']);
  ch.send(ORG, A, crc('4.99'), c.backNote(e.id, hs[0]));
  assert.deepEqual(states(await ch.list(e)), ['returned', 'valid', 'valid']);
});

test('a deposit returned once the doors are open keeps its place, so nobody on the waiting list turns into a no-show', async () => {
  const e = make({ cap: 1 }); const ch = chain(); const hs = [1, 2].map(() => c.ticketHash(e.id, c.newSecret()));
  ch.send(A, ORG, crc(5), c.payNote(e.id, hs[0]));
  ch.send(B, ORG, crc(5), c.payNote(e.id, hs[1]));
  ch.send(ORG, A, crc(5), c.backNote(e.id, hs[0]), { time: e.start - 600 });
  const list = await ch.list(e);
  assert.deepEqual(states(list), ['returned', 'over']);
  assert.equal(c.seatsTaken(list), 1);
  assert.deepEqual(c.importCheckins(c.exportCheckins(e.id, { [hs[0]]: 1 }), e, list), [hs[0]], 'attendance survives the return');
  assert.deepEqual(c.nextBatch(list, { [hs[0]]: 1 }).map((g) => g.hash), [hs[1]], 'the waiting guest is owed CRC');
});

test('short and repeated payments are flagged, and a return only settles its own payer', async () => {
  const e = make({ cap: 5 }); const ch = chain(); const h = c.ticketHash(e.id, c.newSecret()); const h2 = c.ticketHash(e.id, c.newSecret());
  ch.send(A, ORG, crc(5), c.payNote(e.id, h));
  ch.send(B, ORG, crc(5), c.payNote(e.id, h));
  ch.send(A, ORG, crc(1), c.payNote(e.id, h2));
  assert.deepEqual(states(await ch.list(e)), ['valid', 'duplicate', 'short']);
  ch.send(ORG, B, crc(5), c.backNote(e.id, h));
  assert.deepEqual(states(await ch.list(e)), ['valid', 'returned', 'short']);
});

test('a token return does not void a ticket, and only the organizer can return', async () => {
  const e = make(); const ch = chain(); const h = c.ticketHash(e.id, c.newSecret());
  ch.send(A, ORG, crc(5), c.payNote(e.id, h));
  ch.send(ORG, A, crc(1), c.backNote(e.id, h));
  ch.send(B, A, crc(5), c.backNote(e.id, h));
  assert.deepEqual(states(await ch.list(e)), ['valid']);
});

test('returned amount follows the 7 % yearly fade and never exceeds the payment', () => {
  const g = { amount: crc(5), time: 0 };
  assert.equal(c.returnAmount(g, 0), crc(5));
  assert.equal(c.returnAmount(g, -100), crc(5));
  assert.equal(c.formatCrc(c.returnAmount(g, 7 * 86400)), '4.993');
  assert.equal(c.formatCrc(c.returnAmount(g, 365.25 * 86400)), '4.65');
});

test('check-ins travel between devices', async () => {
  const e = make(); const ch = chain(); const h = c.ticketHash(e.id, c.newSecret());
  ch.send(A, ORG, crc(5), c.payNote(e.id, h));
  const list = await ch.list(e);
  assert.deepEqual(c.importCheckins(c.exportCheckins(e.id, { [h]: 1 }), e, list), [h]);
  assert.deepEqual(c.importCheckins(c.exportCheckins(e.id, {}), e, list), []);
  assert.throws(() => c.importCheckins('hello', e, list));
  assert.throws(() => c.importCheckins(c.exportCheckins('0'.repeat(16), {}), e, list));
});

test('trust call is limited to 30 days and refuses bad addresses', () => {
  assert.equal(c.trustTx(ORG, A, 0).to, c.HUB);
  assert.ok(c.trustTx(ORG, A, 0).data.endsWith((30 * 86400).toString(16)));
  assert.throws(() => c.trustTx(ORG, ORG));
  assert.throws(() => c.trustTx(ORG, '0x12'));
});

test('the trust button leaves a longer trust alone', () => {
  const now = 1_800_000_000;
  const day = 86400;
  const until = (d) => BigInt(now + d * day);
  assert.equal(c.trustIsLonger(0n, now), false, 'never trusted');
  assert.equal(c.trustIsLonger(until(-5), now), false, 'expired');
  assert.equal(c.trustIsLonger(until(10), now), false, 'ends sooner, so it may be extended');
  assert.equal(c.trustIsLonger(until(c.TRUST_DAYS), now), true, 'the same trust again would add nothing');
  assert.equal(c.trustIsLonger(until(31), now), true);
  assert.equal(c.trustIsLonger(2n ** 96n - 1n, now), true, 'open-ended');
  assert.equal(c.trustEnd(2n ** 96n - 1n), 'with no end date');
  assert.match(c.trustEnd(BigInt(now)), /^until .*2027/);
});

test('a trust counts as set only when the Hub says so for this pair', () => {
  const trust = parseAbi(['event Trust(address indexed truster, address indexed trustee, uint256 expiryTime)']);
  const log = (truster, trustee, address = c.HUB) => ({ address, topics: encodeEventTopics({ abi: trust, args: { truster, trustee } }), data: encodeAbiParameters([{ type: 'uint256' }], [2_000_000_000n]) });
  const receipt = (logs, status = 'success') => ({ status, logs });
  assert.equal(c.trustSet(receipt([log(ORG, A)]), ORG.toLowerCase(), A), 2_000_000_000n);
  assert.equal(c.trustSet(receipt([]), ORG, A), 0n);
  assert.equal(c.trustSet(receipt([log(ORG, B)]), ORG, A), 0n);
  assert.equal(c.trustSet(receipt([log(A, ORG)]), ORG, A), 0n);
  assert.equal(c.trustSet(receipt([log(ORG, A, B)]), ORG, A), 0n);
  assert.equal(c.trustSet(receipt([log(ORG, A)], 'reverted'), ORG, A), 0n);
});

test('batch return: only checked-in guests, one per address, at most ten', () => {
  const g = (hash, from, state = 'valid') => ({ hash, from, state });
  const list = [g('a', A), g('b', A), g('c', B), g('d', ORG, 'returned'), g('e', ORG)];
  const all = { a: 1, b: 1, c: 1, d: 1 };
  assert.deepEqual(c.nextBatch(list, all).map((x) => x.hash), ['a', 'c']);
  assert.deepEqual(c.nextBatch(list, all, (x) => x.hash === 'a').map((x) => x.hash), ['b', 'c']);
  assert.deepEqual(c.nextBatch(list, {}), []);
  const many = Array.from({ length: 25 }, (_, i) => g(`h${i}`, `0x${String(i + 1).padStart(40, '0')}`));
  assert.equal(c.nextBatch(many, Object.fromEntries(many.map((x) => [x.hash, 1]))).length, c.BATCH);
});

test('batch return: a transfer that fails or moves too little is dropped, the rest stays', async () => {
  const log = (to, amount) => ({ address: c.HUB, topics: encodeEventTopics({ abi, eventName: 'StreamCompleted', args: { operator: ORG, from: ORG, to } }), data: encodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], [[1n], [amount]]) });
  const plan = (to, ...txs) => ({ item: { to, amount: crc(5) }, txs });
  const good = { ok: true, logs: [log(A, crc(5))] };
  const plans = [plan(A, { r: { ok: true, logs: [] } }, { r: good }), plan(B, { r: { ok: false, logs: [] } }), plan(B, { r: { ok: true, logs: [log(B, crc(4))] } }), plan(B, { r: { ok: true, logs: [log(A, crc(5))] } })];
  let runs = 0;
  const simulate = async (txs) => { runs++; return txs.map((t) => t.r); };
  assert.deepEqual(await c.pickBatch(ORG, plans, simulate), [plans[0]]);
  assert.equal(runs, 4);
  assert.deepEqual(await c.pickBatch(ORG, [plans[1]], simulate), []);
  await assert.rejects(c.pickBatch(ORG, plans, async () => { throw new Error('rpc down'); }));
});
