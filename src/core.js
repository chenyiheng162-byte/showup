// Pure logic: event links, ticket secrets, ticket matching, check-in. No DOM, no network.
import {
  getAddress, isAddress, parseUnits, formatUnits, decodeEventLog, parseAbi, hexToString, encodeFunctionData, sha256, stringToBytes,
} from 'viem';

export const HUB = '0xc12C1E50ABB450d6205Ea2C3Fa861b3B834d13e8';
export const TRUST_DAYS = 30;
/** Doors open before the start. A return from then on goes to a guest who had the place. */
const DOORS = 2 * 3600;
const MAX_PRICE = 10_000n * 10n ** 18n;
const YEAR = 365.25 * 86400;

const randomHex = (bytes, random = (b) => crypto.getRandomValues(b)) =>
  Array.from(random(new Uint8Array(bytes)), (x) => x.toString(16).padStart(2, '0')).join('');
const shortHash = (text, chars) => sha256(stringToBytes(text)).slice(2, 2 + chars);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

// ---------- events ----------

const wire = (e) => ({ v: 1, to: e.to, p: e.price.toString(), c: e.cap, s: e.start, k: e.deposit ? 'd' : 't', t: e.title, w: e.place, n: e.nonce });

/** The id is a hash of every field, so a link with a changed price or recipient is a different event. */
const withId = (e) => ({ ...e, id: shortHash(JSON.stringify(wire(e)), 16) });

export function makeEvent({ to, title, place, start, price, cap, deposit, nonce = randomHex(6) }, now = Date.now() / 1000) {
  const t = String(title ?? '').trim();
  if (!t) throw new Error('Give the event a name.');
  const p = String(price).trim();
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(p) || parseUnits(p, 18) <= 0n || parseUnits(p, 18) > MAX_PRICE) {
    throw new Error('Price must be between 0.01 and 10000 CRC, with at most 2 decimals.');
  }
  const c = Number(cap);
  if (!Number.isInteger(c) || c < 1 || c > 300) throw new Error('Places must be a whole number from 1 to 300.');
  if (!Number.isInteger(start) || start < now) throw new Error('Pick a start time in the future.');
  return withId({ to: getAddress(to), title: t.slice(0, 60), place: String(place ?? '').trim().slice(0, 80), start, price: parseUnits(p, 18), cap: c, deposit: Boolean(deposit), nonce });
}

export const encodeEvent = (e) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(wire(e)))));

/** Parses untrusted link data. `decoded` = the host already base64-decoded it. Returns null if invalid. */
export function decodeEvent(raw, decoded = false) {
  try {
    if (!raw || String(raw).length > 2000) return null;
    const bin = decoded ? String(raw) : atob(String(raw).trim());
    const o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    if (o?.v !== 1 || !isAddress(o.to) || typeof o.p !== 'string' || !/^\d{1,30}$/.test(o.p)) return null;
    const price = BigInt(o.p);
    if (price <= 0n || price > MAX_PRICE) return null;
    if (!Number.isInteger(o.c) || o.c < 1 || o.c > 300 || !Number.isInteger(o.s) || o.s < 1e9 || o.s > 1e10) return null;
    if (o.k !== 'd' && o.k !== 't') return null;
    if (typeof o.t !== 'string' || !o.t || o.t.length > 60 || typeof o.w !== 'string' || o.w.length > 80) return null;
    if (typeof o.n !== 'string' || !/^[0-9a-f]{12}$/.test(o.n)) return null;
    return withId({ to: getAddress(o.to), title: o.t, place: o.w, start: o.s, price, cap: o.c, deposit: o.k === 'd', nonce: o.n });
  } catch {
    return null;
  }
}

export const formatCrc = (atto) => formatUnits(atto, 18);
export const eventUrl = (appUrl, e, extra = '') => `${appUrl}?${extra}data=${encodeURIComponent(encodeEvent(e))}`;
/** Link that opens the event inside the Circles host, where the wallet is. */
export const hostLink = (appUrl, e) => `https://circles.gnosis.io/playground?url=${encodeURIComponent(eventUrl(appUrl, e))}`;
/** Door page: opened directly in the browser, because the Circles host gives mini apps no camera. */
export const doorLink = (appUrl, e) => eventUrl(appUrl, e, 'door=1&');
/** The secret sits after `#`, so it is never sent to the web server. */
export const ticketLink = (appUrl, e, secret) => `${eventUrl(appUrl, e)}#t=${secret}`;

// ---------- tickets ----------

export const newSecret = (random) => randomHex(16, random);
export const isSecret = (s) => /^[0-9a-f]{32}$/.test(s || '');
/** What goes on chain. The QR code holds the secret, so reading the chain is not enough to copy a ticket. */
export const ticketHash = (eventId, secret) => shortHash(`${eventId}:${secret}`, 32);
export const payNote = (eventId, hash) => `showup:${eventId}:${hash}`;
export const backNote = (eventId, hash) => `showback:${eventId}:${hash}`;
export const ticketCode = (eventId, secret) => `SHOWUP:${eventId}:${secret}`;

/** Text of a CrcV2 transfer annotation (version 1, type 0x0001), or null. */
export function annotationText(hex) {
  const m = /^0x01([0-9a-fA-F]{4})([0-9a-fA-F]{4})([0-9a-fA-F]*)$/.exec(hex || '');
  if (!m || parseInt(m[1], 16) !== 1) return null;
  const len = parseInt(m[2], 16) * 2;
  return m[3].length >= len ? hexToString(`0x${m[3].slice(0, len)}`) : null;
}

const hubEvents = parseAbi(['event StreamCompleted(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] amounts)']);

/** CRC that actually moved from `from` to `to` in this receipt, according to the Hub contract. */
export function streamedAmount(receipt, from, to) {
  if (receipt?.status !== 'success') return 0n;
  let sum = 0n;
  for (const log of receipt.logs) {
    if (!same(log.address, HUB)) continue;
    let ev;
    try { ev = decodeEventLog({ abi: hubEvents, data: log.data, topics: log.topics }); } catch { continue; }
    if (!same(ev.args.from, from) || !same(ev.args.to, to)) continue;
    for (const v of ev.args.amounts) sum += v;
  }
  return sum;
}

/** Rows whose note belongs to this event. A transaction with two notes between one pair is dropped: its money cannot be assigned. */
function notes(rows, prefix) {
  const perTx = new Map();
  for (const r of rows) {
    const key = `${r.transactionHash}:${r.from}:${r.to}`.toLowerCase();
    if (!perTx.has(key)) perTx.set(key, new Map());
    perTx.get(key).set(r.data, r);
  }
  const out = [];
  for (const group of perTx.values()) {
    if (group.size !== 1) continue;
    const [r] = group.values();
    const text = annotationText(r.data);
    const hash = text?.startsWith(prefix) ? text.slice(prefix.length) : '';
    if (/^[0-9a-f]{32}$/.test(hash) && !same(r.from, r.to)) out.push({ ...r, hash });
  }
  return out;
}

/**
 * Builds the guest list. Notes only find candidate transactions; money is counted from Hub events,
 * so a fake note cannot create a ticket or a return.
 * state: valid | over (sold out before this payment) | short | duplicate | returned
 */
export async function buildGuestList(event, received, sent, getReceipt) {
  const pays = notes(received, payNote(event.id, '')).filter((r) => same(r.to, event.to));
  const backs = notes(sent, backNote(event.id, '')).filter((r) => same(r.from, event.to));
  const amountOf = async (r) => ({ ...r, amount: streamedAmount(await getReceipt(r.transactionHash), r.from, r.to) });
  const [paid, returned] = await Promise.all([Promise.all(pays.map(amountOf)), Promise.all(backs.map(amountOf))]);
  paid.sort((a, b) => a.blockNumber - b.blockNumber || a.transactionIndex - b.transactionIndex);

  const pot = new Map();
  const lastBack = new Map();
  for (const r of returned) {
    const key = `${r.hash}:${r.to}`.toLowerCase();
    pot.set(key, (pot.get(key) ?? 0n) + r.amount);
    lastBack.set(key, Math.max(lastBack.get(key) ?? 0, r.timestamp));
  }
  const used = new Set();
  let seats = 0;
  const list = [];
  for (const r of paid) {
    if (r.amount === 0n) continue;
    const key = `${r.hash}:${r.from}`.toLowerCase();
    const left = pot.get(key) ?? 0n;
    let state = 'valid';
    if (used.has(r.hash)) state = 'duplicate';
    else if (r.amount < event.price) state = 'short';
    else if (seats >= event.cap) state = 'over';
    let seat = state === 'valid';
    // Returned CRC may have faded a little since the payment, hence 90 %.
    if (left * 10n >= r.amount * 9n) {
      state = 'returned';
      pot.set(key, left > r.amount ? left - r.amount : 0n);
      // Cancelled before the doors open: the place is free again. Returned later: the guest had the place, so nobody moves up.
      seat &&= lastBack.get(key) >= event.start - DOORS;
    }
    if (seat) seats++;
    if (state === 'valid' || state === 'over') used.add(r.hash);
    list.push({ hash: r.hash, from: getAddress(r.from), amount: r.amount, time: r.timestamp, tx: r.transactionHash, state, seat });
  }
  return list;
}

export const seatsTaken = (list) => list.filter((g) => g.seat).length;

/** CRC balances fade by 7 % a year. Returning the faded amount never costs the organizer more than what is left of the payment. */
export function returnAmount(guest, now = Date.now() / 1000) {
  const years = Math.max(0, now - guest.time) / YEAR;
  const ppm = BigInt(Math.floor(0.93 ** years * 1e6));
  const unit = 10n ** 14n;
  return ((guest.amount * ppm) / 1_000_000n / unit) * unit;
}

// ---------- returning many deposits at once ----------

export const BATCH = 10;

/**
 * Guests for the next one-confirmation return: checked in, or paid without getting a place. Not returned, not just
 * sent. One per address, because
 * two notes between the same pair in one transaction could not be told apart afterwards.
 */
export function nextBatch(list, checkedIn, skip = () => false) {
  const seen = new Set();
  return list.filter((g) => {
    const who = g.from.toLowerCase();
    const due = g.state === 'valid' ? checkedIn[g.hash] : g.state !== 'returned';
    if (!due || skip(g) || seen.has(who)) return false;
    seen.add(who);
    return true;
  }).slice(0, BATCH);
}

/**
 * Drops plans until the rest succeeds together. plans: [{ item: { to, amount }, txs }].
 * `simulate(txs)` returns one { ok, logs } per call. A plan counts only if the Hub reports the full amount.
 */
export async function pickBatch(from, plans, simulate) {
  let kept = plans;
  while (kept.length) {
    const results = await simulate(kept.flatMap((p) => p.txs));
    let at = 0;
    const bad = kept.findIndex((p) => {
      const mine = results.slice(at, at += p.txs.length);
      return mine.length !== p.txs.length || mine.some((r) => !r.ok)
        || streamedAmount({ status: 'success', logs: mine.flatMap((r) => r.logs) }, from, p.item.to) < p.item.amount;
    });
    if (bad < 0) return kept;
    kept = kept.filter((_, i) => i !== bad);
  }
  return [];
}

// ---------- door ----------

/** Decides what the door shows for a scanned code. `checkedIn` maps ticket hash -> time. */
export function checkTicket(text, event, list, checkedIn) {
  const m = /^SHOWUP:([0-9a-f]{16}):([0-9a-f]{32})$/.exec(String(text).trim());
  if (!m) return { ok: false, code: 'unknown', message: 'This is not a ShowUp ticket.' };
  if (m[1] !== event.id) return { ok: false, code: 'other-event', message: 'This ticket is for another event.' };
  const hash = ticketHash(event.id, m[2]);
  const guest = list.find((g) => g.hash === hash && g.state === 'valid') ?? list.find((g) => g.hash === hash);
  if (!guest) return { ok: false, code: 'not-paid', message: 'No payment found for this ticket.' };
  if (guest.state === 'over') return { ok: false, code: 'over', guest, message: 'Paid after the event was full.' };
  if (guest.state === 'returned') return { ok: false, code: 'returned', guest, message: 'This ticket was already paid back.' };
  if (guest.state !== 'valid') return { ok: false, code: guest.state, guest, message: 'The payment is not complete.' };
  if (checkedIn[hash]) return { ok: false, code: 'again', guest, message: `Already checked in at ${new Date(checkedIn[hash]).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` };
  return { ok: true, code: 'ok', guest, message: 'Welcome!' };
}

/** Text that carries check-ins from the door phone to the organizer's wallet view (or merges two doors). */
export const exportCheckins = (eventId, checkedIn) => `SHOWUP-IN:${eventId}:${Object.keys(checkedIn).map((h) => h.slice(0, 12)).join('.')}`;

export function importCheckins(text, event, list) {
  const m = /^SHOWUP-IN:([0-9a-f]{16}):([0-9a-f.]*)$/.exec(String(text).trim());
  if (!m) throw new Error('Paste the whole check-in code from the door page.');
  if (m[1] !== event.id) throw new Error('This check-in code belongs to another event.');
  const wanted = new Set(m[2].split('.').filter((x) => x.length === 12));
  return list.filter((g) => g.seat && wanted.has(g.hash.slice(0, 12))).map((g) => g.hash);
}

// ---------- trust ----------

const trustAbi = parseAbi(['function trust(address _trustReceiver, uint96 _expiry)']);
const trustEvent = parseAbi(['event Trust(address indexed truster, address indexed trustee, uint256 expiryTime)']);

/** Hub.trust call that lets `friend` pay `me` with their own CRC for TRUST_DAYS. Throws on bad input. */
export function trustTx(me, friend, nowSeconds = Math.floor(Date.now() / 1000)) {
  const to = String(friend).trim();
  if (!isAddress(to) || /^0x0{40}$/.test(to)) throw new Error('Paste the full 0x address of your guest.');
  if (same(to, String(me))) throw new Error('That is your own address.');
  return { to: HUB, value: '0x0', data: encodeFunctionData({ abi: trustAbi, functionName: 'trust', args: [getAddress(to), BigInt(nowSeconds + TRUST_DAYS * 86400)] }) };
}

/** The Hub replaces the old expiry. True if a new TRUST_DAYS trust would cut this one short, or add less than a day. */
export const trustIsLonger = (expiry, nowSeconds = Math.floor(Date.now() / 1000)) => BigInt(expiry) > BigInt(nowSeconds + (TRUST_DAYS - 1) * 86400);

/** "until <date>", or "with no end date" for the far-future expiry that wallets use for open-ended trust. */
export const trustEnd = (expiry) => (BigInt(expiry) > 4_102_444_800n ? 'with no end date' : `until ${new Date(Number(expiry) * 1000).toLocaleDateString([], { dateStyle: 'medium' })}`);

/** Expiry that this receipt set for `me` trusting `friend`, read from the Hub event. 0 if the call had no effect. */
export function trustSet(receipt, me, friend) {
  let expiry = 0n;
  if (receipt?.status !== 'success') return expiry;
  for (const log of receipt.logs) {
    if (!same(log.address, HUB)) continue;
    let ev;
    try { ev = decodeEventLog({ abi: trustEvent, data: log.data, topics: log.topics }); } catch { continue; }
    if (same(ev.args.truster, me) && same(ev.args.trustee, friend)) expiry = ev.args.expiryTime;
  }
  return expiry;
}
