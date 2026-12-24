// Network side: read-only queries and transaction construction. Never signs anything.
import { CirclesRpc } from '@aboutcircles/sdk-rpc';
import { TransferBuilder } from '@aboutcircles/sdk-transfers';
import { circlesConfig, encodeCrcV2TransferData } from '@aboutcircles/sdk-utils';
import { createPublicClient, http, hexToBytes, getAddress, parseAbi } from 'viem';
import { gnosis } from 'viem/chains';
import { HUB, buildGuestList, pickBatch, streamedAmount } from './core.js';

let clients;
function net() {
  clients ??= {
    rpc: new CirclesRpc(circlesConfig[100].circlesRpcUrl),
    evm: createPublicClient({ chain: gnosis, transport: http('https://rpc.aboutcircles.com/', { batch: { batchSize: 20 } }) }),
  };
  return clients;
}

/** Transactions for a CRC transfer along trust paths, carrying `note`. */
export async function buildTransfer(from, to, amount, note) {
  const txs = await new TransferBuilder(circlesConfig[100]).constructAdvancedTransfer(getAddress(from), getAddress(to), amount, {
    useWrappedBalances: true,
    txData: hexToBytes(encodeCrcV2TransferData([note], 0x0001)),
  });
  return txs.map((t) => ({ to: t.to, data: t.data, value: `0x${(t.value ?? 0n).toString(16)}` }));
}

/** Runs calls in order on a copy of the latest block. Returns one { ok, logs } per call. Nothing is sent. */
export async function simulateCalls(from, txs) {
  const calls = txs.map(({ to, data, value }) => ({ from, to, data, value }));
  const [block] = await net().evm.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ calls }] }, 'latest'] });
  return block.calls.map((c) => ({ ok: c.status === '0x1', logs: c.logs ?? [], error: c.error?.message ?? '' }));
}

/**
 * CRC that would reach `to`, or null when the node could not tell. That includes its own gas cap: long paths can hit it,
 * which says nothing about the real transaction.
 */
export async function dryRun(from, to, txs) {
  let results;
  try { results = await simulateCalls(from, txs); } catch { return null; }
  if (results.some((r) => /out of gas/i.test(r.error))) return null;
  return streamedAmount({ status: results.every((r) => r.ok) ? 'success' : 'reverted', logs: results.flatMap((r) => r.logs) }, from, to);
}

/**
 * Several transfers for one wallet confirmation. Each path is found on its own, so two of them may want the same
 * tokens; the whole batch is simulated and every transfer that would fail is left out.
 * items: [{ to, amount, note }]. Returns { txs, items } with the items that fit.
 */
export async function buildBatch(from, items) {
  const found = await Promise.allSettled(items.map((i) => buildTransfer(from, i.to, i.amount, i.note)));
  const plans = items.map((item, i) => ({ item, txs: found[i].value })).filter((p) => p.txs);
  const kept = await pickBatch(from, plans, (txs) => simulateCalls(from, txs));
  return { txs: kept.flatMap((p) => p.txs), items: kept.map((p) => p.item) };
}

/** Unix time until which `truster` accepts the CRC of `trustee`; 0 if never trusted. */
export async function trustExpiry(truster, trustee) {
  const [, expiry] = await net().evm.readContract({
    address: HUB,
    abi: parseAbi(['function trustMarkers(address, address) view returns (address previous, uint96 expiry)']),
    functionName: 'trustMarkers',
    args: [getAddress(truster), getAddress(trustee)],
  });
  return expiry;
}

export const waitReceipt = (hash) => net().evm.waitForTransactionReceipt({ hash, timeout: 90_000 });

const receipts = new Map();
async function receipt(hash) {
  if (!receipts.has(hash)) receipts.set(hash, await net().evm.getTransactionReceipt({ hash }));
  return receipts.get(hash);
}

async function rows(address, direction, maxPages = 10) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < maxPages; i++) {
    const page = await net().rpc.transaction.getTransferData(address, direction, null, null, null, 100, cursor);
    out.push(...page.results);
    if (!page.hasMore) return { out, truncated: false };
    cursor = page.nextCursor;
  }
  return { out, truncated: true };
}

export async function guestList(event) {
  const [received, sent] = await Promise.all([rows(event.to, 'received'), rows(event.to, 'sent')]);
  return { list: await buildGuestList(event, received.out, sent.out, receipt), truncated: received.truncated || sent.truncated };
}

const names = new Map();
/** Fills and returns the address -> profile name cache. Missing names stay null. */
export async function loadNames(addresses) {
  const missing = [...new Set(addresses)].filter((a) => !names.has(a));
  for (let i = 0; i < missing.length; i += 50) {
    const part = missing.slice(i, i + 50);
    try {
      const found = await net().rpc.profile.getProfileByAddressBatch(part);
      part.forEach((a, j) => names.set(a, found[j]?.name || null));
    } catch { /* names are decoration; addresses are always shown */ }
  }
  return names;
}
