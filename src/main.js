import { onWalletChange, sendTransactions, isMiniappMode, onAppData, requestCreateAccount } from '@aboutcircles/miniapp-sdk';
import QRCode from 'qrcode';
import { getAddress } from 'viem';
import {
  makeEvent, decodeEvent, encodeEvent, formatCrc, hostLink, doorLink, ticketLink, newSecret, isSecret, ticketHash, payNote, backNote, ticketCode,
  streamedAmount, seatsTaken, returnAmount, checkTicket, exportCheckins, importCheckins, trustTx, trustSet, trustIsLonger, trustEnd, TRUST_DAYS, nextBatch,
} from './core.js';
import { buildTransfer, buildBatch, dryRun, guestList, loadNames, trustExpiry, waitReceipt } from './chain.js';
import { makeDemo } from './demo.js';
import { startScanner } from './door.js';

const $ = (id) => document.getElementById(id);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const ticketNo = (hash) => hash.slice(0, 6).toUpperCase();
const appUrl = location.origin + location.pathname;
const params = new URLSearchParams(location.search);
const RECENT = 10 * 60_000;

let me = null;
let event = null;
let guests = null; // null until the first successful read
let truncated = false;
let names = new Map();
let busy = false;
let demo = null;
let stopScanner = null;
let showTicket = false; // scroll to the ticket once it is drawn

// ---------- small helpers ----------

/** localStorage that survives being blocked: values then live for this visit only. */
const memory = new Map();
const store = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(`showup:${key}`)) ?? memory.get(key) ?? fallback; } catch { return memory.get(key) ?? fallback; }
  },
  set(key, value) {
    memory.set(key, value);
    if (demo) return true;
    try { localStorage.setItem(`showup:${key}`, JSON.stringify(value)); return true; } catch { return false; }
  },
};

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function status(text, kind = 'info') {
  $('status').textContent = text;
  $('status').className = text ? `status ${kind}` : 'status hidden';
  if (text) $('status').scrollIntoView?.({ block: 'nearest' });
}

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    status(done, 'success');
  } catch {
    status(`Copy this by hand: ${text}`);
  }
}

/** Once a ticket is on screen, messages go above it. Everywhere else they float at the bottom. */
function placeStatus() {
  const above = !isDoor() && !isOwner() && $('tickets').querySelector('.qr');
  if (above) {
    if ($('tickets').previousElementSibling !== $('status')) $('tickets').before($('status'));
  } else if ($('status').parentElement !== document.querySelector('main')) document.querySelector('main').append($('status'));
}

/** Runs one wallet action at a time and shows its error. */
async function action(fn) {
  if (busy) return;
  busy = true;
  render();
  try {
    await fn();
  } catch (e) {
    console.error(e);
    status(e.shortMessage || e.message || String(e), 'error');
  } finally {
    busy = false;
    render();
  }
}

const nameOf = (address) => names.get(address) || short(address);
const isDoor = () => (demo ? demo.role === 'door' : Boolean(params.get('door')));
const isOwner = () => Boolean(me && event && me === event.to);
const checkins = () => store.get(`in:${event.id}`, {});
const setCheckin = (hash, on = true) => {
  const all = checkins();
  if (on) all[hash] ??= Date.now(); else delete all[hash];
  store.set(`in:${event.id}`, all);
};

// ---------- reading ----------

let reading = null;
function refresh() {
  if (!event || demo) return Promise.resolve();
  const wanted = event.id;
  reading ??= guestList(event)
    .then(async (r) => {
      if (event.id !== wanted) return;
      guests = r.list;
      truncated = r.truncated;
      $('door-fresh').textContent = `Guest list read at ${new Date().toLocaleTimeString()}. Scans keep working if the connection drops.`;
      render();
      names = await loadNames([event.to, ...guests.map((g) => g.from)]);
      render();
    })
    .catch((e) => {
      console.error(e);
      const text = guests ? 'Could not refresh. Showing the last list that was read.' : 'Could not read the chain. Try again.';
      $('ev-seats').textContent = text;
      $('door-fresh').textContent = text;
    })
    .finally(() => { reading = null; });
  return reading;
}

// ---------- rendering ----------

function render() {
  if (!event) return;
  placeStatus();
  if (isDoor()) return renderDoor();
  const free = guests ? Math.max(0, event.cap - seatsTaken(guests)) : null;
  const over = Date.now() / 1000 > event.start + 6 * 3600;
  $('ev-to').textContent = names.get(event.to) ? `${names.get(event.to)} (${event.to})` : event.to;
  if (free !== null) $('ev-seats').textContent = free ? `${free} of ${event.cap} places left` : 'Sold out';
  if (truncated) $('ev-seats').textContent += ' (only recent payments were checked)';

  const own = isOwner();
  $('guest').classList.toggle('hidden', own);
  $('organizer').classList.toggle('hidden', !own);
  $('deposit-terms').classList.toggle('hidden', !event.deposit || own);
  $('ev-kind').textContent = !event.deposit ? 'The CRC goes straight to the organizer, who keeps it.'
    : own ? 'Before paying, guests read that you say you will send the deposit back if they come, and that you may keep it if they do not.' : '';
  const have = myTickets().length > 0;
  const closed = over ? 'This event is over' : free === 0 ? 'Sold out' : '';
  // A plain browser tab has no wallet: a link into Circles, not a button that cannot be pressed.
  const outside = !demo && !me && !isMiniappMode() && !closed;
  $('open-circles').classList.toggle('hidden', !outside);
  $('open-circles').href = hostLink(appUrl, event);
  $('buy').disabled = !me || busy || Boolean(closed) || free === null;
  $('buy').textContent = closed || (!me ? 'Sign in to RSVP'
    : `${have ? 'Pay for one more person' : event.deposit ? 'Pay deposit' : 'Buy ticket'} · ${formatCrc(event.price)} CRC`);
  $('buy').classList.toggle('secondary', have);
  $('buy').classList.toggle('hidden', outside || (have && free === 0));
  for (const id of ['signup', 'signin-hint']) $(id).classList.toggle('hidden', Boolean(me) || !isMiniappMode());
  renderTickets();
  if (own) renderGuests();
}

/** Secrets kept on this device that belong to a payment on chain or to one just sent. */
function myTickets() {
  const fromLink = new URLSearchParams(location.hash.slice(1)).get('t');
  const saved = store.get(`tickets:${event.id}`, []);
  if (isSecret(fromLink) && !saved.some((t) => t.secret === fromLink)) saved.push({ secret: fromLink, sent: 1 });
  return saved
    .map((t) => {
      const hash = ticketHash(event.id, t.secret);
      return { ...t, hash, guest: guests?.find((g) => g.hash === hash) };
    })
    .filter((t) => t.guest || t.sent);
}

let ticketKey = '';
async function renderTickets() {
  const list = myTickets();
  const key = JSON.stringify([event.id, guests === null, list.map((t) => [t.hash, t.guest?.state])]);
  if (key === ticketKey) return;
  ticketKey = key;
  const cards = await Promise.all(list.map(async (t) => {
    const state = t.guest?.state;
    const card = el('div', { className: 'ticket' });
    if (state === 'valid') {
      const qr = el('img', { className: 'qr', alt: 'Your ticket QR code' });
      qr.src = await QRCode.toDataURL(ticketCode(event.id, t.secret), { width: 500, margin: 2 });
      const save = el('button', { type: 'button', textContent: demo ? 'Next: show it at the door' : 'Copy ticket link' });
      save.addEventListener('click', () => demo ? (setRole('door'), onScan(ticketCode(event.id, t.secret))) : copy(ticketLink(appUrl, event, t.secret), 'Ticket link copied. Send it to yourself: whoever has it can use the ticket.'));
      card.append(el('b', { textContent: `Ticket ${ticketNo(t.hash)}` }), qr, el('p', { textContent: 'Show this at the door.' }),
        el('p', { className: 'muted', textContent: demo ? 'Demo ticket. A real one is paid from your Circles wallet.' : 'Take a screenshot or copy the link now. The browser may clear this page.' }), save);
    } else {
      const text = {
        over: 'You paid just after the last place went. If a place frees up, this becomes a ticket. Otherwise ask the organizer to return your CRC.',
        returned: 'Your CRC was sent back.',
        short: 'The payment is smaller than the price. Ask the organizer to return it.',
        duplicate: 'This payment repeats another ticket. Ask the organizer to return it.',
      }[state] ?? (guests ? 'Payment not found on chain yet. Do not pay again before you check your Circles balance.' : 'Checking your payment…');
      card.append(el('b', { textContent: `Ticket ${ticketNo(t.hash)}` }), el('p', { textContent: text }));
    }
    return card;
  }));
  if (key !== ticketKey) return;
  $('tickets').replaceChildren(...cards);
  placeStatus();
  if (showTicket && $('tickets').querySelector('.qr')) {
    showTicket = false;
    (cards.length > 1 ? cards.at(-1) : $('status')).scrollIntoView({ block: 'start' });
  }
}

function guestRow(g, side) {
  const who = g.tx
    ? el('a', { href: `https://gnosisscan.io/tx/${g.tx}`, target: '_blank', rel: 'noreferrer', textContent: nameOf(g.from) })
    : el('b', { textContent: nameOf(g.from) });
  const note = { over: ' · waiting list', short: ' · paid too little', duplicate: ' · repeated ticket', returned: ' · CRC returned' }[g.state] ?? '';
  return el('li', {}, el('div', { className: 'who' }, who, el('small', { textContent: `${ticketNo(g.hash)} · ${short(g.from)} · ${formatCrc(g.amount)} CRC${note}` })), side);
}

const justSent = (g) => Date.now() - (store.get(`back:${event.id}`, {})[g.hash + g.from] ?? 0) < RECENT;
const nextReturns = () => nextBatch(guests ?? [], checkins(), justSent);

function withSeen(row, g, seen) {
  if (seen[g.hash]) row.querySelector('small').append(el('span', { className: 'in', textContent: ' · ✓ was here' }));
  return row;
}

function renderGuests() {
  if (!guests) return;
  const seen = checkins();
  const inside = guests.filter((g) => g.seat && seen[g.hash]).length;
  $('summary').textContent = `${seatsTaken(guests)} paid · ${inside} checked in · ${guests.filter((g) => g.state === 'returned').length} returned`;
  const batch = nextReturns();
  $('fade').classList.toggle('hidden', !event.deposit || !guests.some((g) => g.state !== 'returned' && returnAmount(g) < g.amount));
  $('return-all').classList.toggle('hidden', !event.deposit || batch.length < 2);
  $('batch-hint').classList.toggle('hidden', !event.deposit || batch.length > 1 || guests.some((g) => g.state === 'returned') || !guests.some((g) => g.state === 'valid'));
  $('return-all').disabled = busy;
  $('return-all').textContent = `Return ${batch.length} deposits at once · ${formatCrc(batch.reduce((n, g) => n + returnAmount(g), 0n))} CRC`;
  $('guests').replaceChildren(...guests.map((g) => {
    if (g.state === 'returned') return withSeen(guestRow(g, ''), g, seen);
    if (justSent(g)) return guestRow(g, el('span', { className: 'in', textContent: 'Return sent…' }));
    const amount = returnAmount(g);
    const button = el('button', { type: 'button', disabled: busy, textContent: `Return ${formatCrc(amount)} CRC` });
    if (!(event.deposit && seen[g.hash])) button.className = 'secondary';
    button.addEventListener('click', () => action(() => giveBack(g, amount)));
    return withSeen(guestRow(g, button), g, seen);
  }));
  if (!guests.length) $('guests').replaceChildren(el('li', { className: 'muted', textContent: 'Nobody has paid yet. Share the event link.' }));
}

// ---------- wallet actions ----------

async function pay(to, amount, note, onSent) {
  status('Finding a trust path…');
  const txs = await buildTransfer(me, to, amount, note);
  const arrives = await dryRun(me, to, txs);
  if (arrives !== null && arrives < amount) throw new Error('A test run shows this transfer would not arrive in full. Nothing was sent. Try again in a minute.');
  status(`Confirm in your wallet: ${formatCrc(amount)} CRC to ${nameOf(to)} (${to}).`);
  const hashes = await sendTransactions(txs);
  onSent();
  status('Waiting for confirmation…');
  const receipt = await waitReceipt(hashes.at(-1));
  // A smart-account bundle can succeed while our own call inside it reverted, so check the Hub event.
  return streamedAmount(receipt, me, to) > 0n;
}

/** The indexer trails the chain by a few seconds. */
async function refreshUntil(done) {
  for (let i = 0; i < 6; i++) {
    await refresh();
    if (done()) return true;
    await new Promise((r) => setTimeout(r, 2500));
  }
  return false;
}

async function buy() {
  if (demo) {
    const secret = newSecret();
    demo.secrets.push(secret);
    demo.list.push({ hash: ticketHash(event.id, secret), from: me, amount: event.price, time: Math.floor(Date.now() / 1000), tx: '', state: 'valid', seat: true });
    store.set(`tickets:${event.id}`, [...store.get(`tickets:${event.id}`, []), { secret, sent: 1 }]);
    showTicket = true;
    return status('Ticket ready. Next, show it at the door.', 'success');
  }
  await refresh();
  if (!guests || seatsTaken(guests) >= event.cap) throw new Error(guests ? 'The last place was just taken. Nothing was paid.' : 'Could not check free places. Nothing was paid.');
  const key = `tickets:${event.id}`;
  const secret = newSecret();
  const hash = ticketHash(event.id, secret);
  const mark = (sent) => store.set(key, [...store.get(key, []).filter((t) => t.secret !== secret), { secret, sent }]);
  // Saved before paying: the secret is the ticket.
  const kept = mark(0);
  let moved;
  try {
    moved = await pay(event.to, event.price, payNote(event.id, hash), () => { mark(Date.now()); renderTickets(); });
  } catch (e) {
    const text = e.shortMessage || e.message || String(e);
    if (!/path/i.test(text)) throw e;
    $('copy-ask').classList.remove('hidden');
    throw new Error('No trust path to the organizer yet, or not enough CRC. Nothing was paid. Send the organizer the message below, then try again.');
  }
  if (!moved) { mark(0); ticketKey = ''; throw new Error('No CRC moved on chain. You were not charged.'); }
  showTicket = true;
  const found = await refreshUntil(() => guests?.some((g) => g.hash === hash));
  if (!found) return status('Paid. Your ticket appears here once the payment is indexed.', 'success');
  status(kept ? 'Paid. Save your ticket now.' : 'Paid. This browser blocks storage: copy the ticket link before you leave.', 'success');
}

function markReturn(guest, on) {
  const key = `back:${event.id}`;
  const all = store.get(key, {});
  if (on) all[guest.hash + guest.from] = Date.now(); else delete all[guest.hash + guest.from];
  store.set(key, all);
}
const isReturned = (guest) => guests.some((g) => g.hash === guest.hash && g.from === guest.from && g.state === 'returned');

/** One wallet confirmation for up to ten checked-in guests. */
async function giveBackAll() {
  const batch = nextReturns();
  if (demo) {
    for (const g of batch) g.state = 'returned';
    return status(`Demo: ${batch.length} deposits returned with one confirmation.`, 'success');
  }
  status('Finding trust paths and testing the batch…');
  let plan;
  try {
    plan = await buildBatch(me, batch.map((g) => ({ to: g.from, amount: returnAmount(g), note: backNote(event.id, g.hash), guest: g })));
  } catch (e) {
    console.error(e);
    throw new Error('Could not test the batch, so nothing was sent. Return the deposits one by one.');
  }
  if (!plan.items.length) throw new Error('No deposit can be returned this way right now. Nothing was sent. Try them one by one.');
  const total = formatCrc(plan.items.reduce((n, i) => n + i.amount, 0n));
  status(`Confirm in your wallet: ${total} CRC in total to ${plan.items.map((i) => `${nameOf(i.to)} (${formatCrc(i.amount)})`).join(', ')}.`);
  const hashes = await sendTransactions(plan.txs);
  for (const i of plan.items) markReturn(i.guest, true);
  status('Waiting for confirmation…');
  const receipts = await Promise.all(hashes.map(waitReceipt));
  const done = plan.items.filter((i) => receipts.some((r) => streamedAmount(r, me, i.to) > 0n));
  for (const i of plan.items) if (!done.includes(i)) markReturn(i.guest, false);
  if (!done.length) throw new Error('No CRC moved on chain. Nothing was returned.');
  await refreshUntil(() => done.every((i) => isReturned(i.guest)));
  const left = batch.length - done.length;
  status(`Returned ${done.length} deposits.${left ? ` ${left} did not fit in this batch. Press again, or return them one by one.` : ''}`, 'success');
}

async function giveBack(guest, amount) {
  if (demo) {
    guest.state = 'returned';
    return status(`Demo: ${formatCrc(amount)} CRC returned to ${nameOf(guest.from)}.`, 'success');
  }
  const moved = await pay(guest.from, amount, backNote(event.id, guest.hash), () => markReturn(guest, true));
  if (!moved) { markReturn(guest, false); throw new Error('No CRC moved on chain. Nothing was returned.'); }
  await refreshUntil(() => isReturned(guest));
  status(`Returned ${formatCrc(amount)} CRC to ${nameOf(guest.from)}.`, 'success');
}

// ---------- door ----------

function renderDoor() {
  const seen = checkins();
  const valid = (guests ?? []).filter((g) => g.seat);
  $('door-count').textContent = valid.filter((g) => seen[g.hash]).length;
  $('door-total').textContent = guests ? `of ${valid.length} guests are here` : 'Reading the guest list…';
  const q = $('search').value.trim().toLowerCase();
  const hits = valid.filter((g) => !q || `${nameOf(g.from)} ${g.from} ${ticketNo(g.hash)}`.toLowerCase().includes(q));
  $('door-guests').replaceChildren(...hits.map((g) => {
    if (g.state === 'returned') return withSeen(guestRow(g, ''), g, seen);
    const button = el('button', { type: 'button', className: 'secondary', textContent: seen[g.hash] ? 'Undo' : 'Check in' });
    button.addEventListener('click', () => { setCheckin(g.hash, !seen[g.hash]); renderDoor(); });
    return guestRow(g, seen[g.hash] ? el('div', {}, el('span', { className: 'in', textContent: '✓ here ' }), button) : button);
  }));
}

function verdict(r) {
  $('verdict').className = `verdict ${r.ok ? 'yes' : 'no'}`;
  $('verdict-main').textContent = r.ok ? '✓ Let them in' : '✕ Stop';
  $('verdict-sub').textContent = `${r.guest ? `${nameOf(r.guest.from)} · ` : ''}${r.message}`;
  if (navigator.vibrate) navigator.vibrate(r.ok ? 80 : [80, 60, 80]);
}

async function onScan(text) {
  let r = checkTicket(text, event, guests ?? [], checkins());
  if (r.code === 'not-paid' && !demo) {
    // Maybe paid a moment ago: read the chain again before refusing.
    $('verdict').className = 'verdict';
    $('verdict-main').textContent = 'Checking…';
    $('verdict-sub').textContent = '';
    await refresh();
    r = checkTicket(text, event, guests ?? [], checkins());
    if (r.code === 'not-paid' && !guests) r.message = 'The guest list could not be read. Check your connection.';
  }
  if (r.ok) setCheckin(r.guest.hash);
  if (r.ok && demo) demo.last = text;
  verdict(r);
  renderDoor();
}

$('scan').addEventListener('click', async () => {
  if (stopScanner) {
    stopScanner();
    stopScanner = null;
    $('video').classList.add('hidden');
    $('scan').textContent = 'Scan tickets';
    return;
  }
  try {
    $('video').classList.remove('hidden');
    stopScanner = await startScanner($('video'), onScan);
    $('scan').textContent = 'Stop camera';
    status('');
  } catch (e) {
    console.error(e);
    $('video').classList.add('hidden');
    status(isMiniappMode() ? 'Circles gives mini apps no camera. Open this door link in your browser, or check guests in from the list.' : 'No camera access. Allow it in the browser settings, or check guests in from the list.', 'error');
  }
});
$('search').addEventListener('input', renderDoor);
$('copy-checkins').addEventListener('click', () => copy(exportCheckins(event.id, checkins()), 'Check-in code copied.'));

function bringCheckins(input) {
  try {
    if (!guests) throw new Error('Wait until the guest list is loaded.');
    const hashes = importCheckins($(input).value, event, guests);
    hashes.forEach((h) => setCheckin(h));
    $(input).value = '';
    status(`${hashes.length} check-ins added.`, 'success');
    render();
  } catch (e) {
    status(e.message, 'error');
  }
}
$('import-form').addEventListener('submit', (ev) => { ev.preventDefault(); bringCheckins('import'); });
$('door-import-form').addEventListener('submit', (ev) => { ev.preventDefault(); bringCheckins('door-import'); });

for (const b of document.querySelectorAll('[data-demo]')) {
  b.addEventListener('click', () => {
    const seen = checkins();
    if (b.dataset.demo === 'forged') return onScan(ticketCode(event.id, newSecret()));
    if (b.dataset.demo === 'again') return onScan(demo.last);
    const i = demo.list.findIndex((g) => !seen[g.hash]);
    if (i < 0) return status('Every demo guest is already here.');
    status('');
    onScan(ticketCode(event.id, demo.secrets[i]));
  });
}

// ---------- event page ----------

$('buy').addEventListener('click', () => action(buy));
$('return-all').addEventListener('click', () => action(giveBackAll));
$('refresh').addEventListener('click', refresh);
$('copy-link').addEventListener('click', () => copy(hostLink(appUrl, event), 'Event link copied.'));
$('copy-door').addEventListener('click', () => copy(doorLink(appUrl, event), 'Door link copied.'));
$('copy-ask').addEventListener('click', () => copy(
  `Hi! I would like to join "${event.title}" but Circles finds no trust path from me to you. Please open the event, choose "A guest cannot pay?" and add my address: ${me}`,
  'Message copied. Send it to the organizer.',
));
$('signup').addEventListener('click', () => action(async () => {
  await requestCreateAccount();
  status('Signed in.', 'success');
}));
$('trust-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  action(async () => {
    const from = me;
    const friend = $('friend').value.trim();
    const tx = trustTx(from, friend);
    // The Hub replaces the old expiry, so a second call would cut an open-ended trust down to 30 days.
    status('Checking who you already trust…');
    let until;
    try {
      until = await trustExpiry(from, friend);
    } catch (e) {
      console.error(e);
      throw new Error('Could not check whether you already trust this address, so nothing was sent. Try again.');
    }
    if (trustIsLonger(until)) {
      return status(`You already trust this address ${trustEnd(until)}, so nothing was sent. If the payment still fails, your guest may not have enough CRC.`);
    }
    if (me !== from) throw new Error('The account changed, so nothing was sent.');
    status(`Confirm in your wallet: trust ${short(friend)} for ${TRUST_DAYS} days.`);
    const hashes = await sendTransactions([tx]);
    if (!hashes?.length) throw new Error('The wallet gave no transaction id, so this page cannot confirm the trust.');
    status('Waiting for confirmation…');
    if (!trustSet(await waitReceipt(hashes.at(-1)), from, friend)) throw new Error('The trust was not set on chain.');
    status(`Trust confirmed for ${TRUST_DAYS} days. Your guest can try again.`, 'success');
  });
});

function showEvent(e) {
  $('ev-title').textContent = e.title;
  $('ev-when').textContent = new Date(e.start * 1000).toLocaleString([], { dateStyle: 'full', timeStyle: 'short' });
  $('ev-place').textContent = e.place;
  $('ev-price').textContent = `${formatCrc(e.price)} CRC ${e.deposit ? 'deposit' : 'per ticket'}`;
  // What the organizer's return button would offer the day after the event for a deposit paid now.
  const now = Date.now() / 1000;
  const back = returnAmount({ amount: e.price, time: now }, Math.max(now, e.start) + 86400);
  $('ev-back').textContent = `For ${formatCrc(e.price)} CRC paid now, a return the day after the event would be about ${formatCrc(back)} CRC.`;
}

async function open(e) {
  event = e;
  guests = null;
  ticketKey = '';
  $('home').classList.add('hidden');
  if (params.get('door')) {
    $('door').classList.remove('hidden');
    $('door-title').textContent = e.title;
    render();
    await refresh();
    setInterval(() => { if (!document.hidden) refresh(); }, 20_000);
    return;
  }
  $('event').classList.remove('hidden');
  showEvent(e);
  const link = hostLink(appUrl, e);
  $('link').value = link;
  $('open-door').href = doorLink(appUrl, e);
  $('qr').src = await QRCode.toDataURL(link, { width: 480, margin: 1 });
  render();
  refresh();
}

// ---------- home ----------

const localInput = (d) => new Date(d - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

function home() {
  $('home').classList.remove('hidden');
  const inOneWeek = new Date(Date.now() + 7 * 86400_000);
  inOneWeek.setHours(19, 0, 0, 0);
  $('start').value = localInput(inOneWeek);
  // A plain browser tab has no wallet, so it cannot create an event: offer the demo and the way in instead of the form.
  if (!isMiniappMode()) {
    $('outside').before($('demo-link'));
    $('demo-link').classList.remove('secondary');
    $('enter').href = `https://circles.gnosis.io/playground?url=${encodeURIComponent(appUrl)}`;
    $('outside').classList.remove('hidden');
    $('create-form').classList.add('hidden');
  }
  const mine = store.get('events', []).map((raw) => [raw, decodeEvent(raw)]).filter(([, e]) => e);
  $('mine').classList.toggle('hidden', !mine.length);
  $('mine-list').replaceChildren(...mine.map(([raw, e]) => el('li', {}, el('a', {
    href: `?data=${encodeURIComponent(raw)}`, textContent: `${e.title} · ${new Date(e.start * 1000).toLocaleDateString()}`,
  }))));
}

$('create-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  try {
    if (!me) {
      throw new Error(isMiniappMode()
        ? 'Sign in to Circles first, so the app knows where the CRC should go. You can try the demo without a wallet.'
        : 'Open this app inside Circles, so it knows where the CRC should go. You can try the demo without a wallet.');
    }
    const e = makeEvent({
      to: me, title: $('title').value, place: $('place').value, start: Math.floor(new Date($('start').value).getTime() / 1000),
      price: $('price').value, cap: $('cap').value, deposit: document.querySelector('[name=kind]:checked').value === 'd',
    });
    store.set('events', [encodeEvent(e), ...store.get('events', [])].slice(0, 30));
    status('Event created. Copy the link and keep it.', 'success');
    // The invite QR code and the copy button in view, clear of the message at the bottom.
    open(e).then(() => $('qr').decode()).then(() => $('copy-link').scrollIntoView({ block: 'center' })).catch(console.error);
  } catch (e) {
    status(e.message, 'error');
  }
});

// ---------- start ----------

/** Demo only: look at the same event as guest, door helper or organizer. */
function setRole(role) {
  demo.role = role;
  me = role === 'organizer' ? event.to : demo.guest;
  status('');
  for (const b of document.querySelectorAll('[data-role]')) b.setAttribute('aria-pressed', b.dataset.role === role);
  $('door').classList.toggle('hidden', role !== 'door');
  $('event').classList.toggle('hidden', role === 'door');
  $('tickets').classList.toggle('hidden', role !== 'guest');
  $('demo-step').textContent = {
    guest: 'You are a guest. Pay the deposit to get a ticket.',
    door: 'You help at the door. Ada and Bruno are already in. Try the buttons, then go on to 3 Organizer.',
    organizer: 'You are the organizer. In a real event, you first copy the check-in code from the door phone to this page.',
  }[role];
  render();
  window.scrollTo(0, 0);
  // On a laptop or a small phone the batch return would start below the fold.
  if (role === 'organizer') $('return-all').scrollIntoView({ block: 'nearest' });
}
$('demo-to-organizer').addEventListener('click', () => setRole('organizer'));
for (const b of document.querySelectorAll('[data-role]')) b.addEventListener('click', () => setRole(b.dataset.role));

onWalletChange((address) => {
  if (demo) return;
  me = address ? getAddress(address) : null;
  $('badge').textContent = me ? short(me) : isMiniappMode() ? 'Not signed in' : params.get('door') ? 'Door' : 'Preview (no wallet)';
  render();
});

function load(raw, decoded) {
  const e = decodeEvent(raw, decoded);
  if (e) return open(e);
  home();
  status('This event link is damaged. Ask for a new one.', 'error');
}

if (params.get('demo')) {
  demo = makeDemo();
  ({ event, list: guests, names } = demo);
  store.set(`in:${event.id}`, demo.arrived);
  for (const id of ['demo-note', 'demo-scans']) $(id).classList.remove('hidden');
  for (const node of [$('scan'), $('refresh'), ...document.querySelectorAll('.real')]) node.classList.add('hidden');
  $('door-title').textContent = event.title;
  $('badge').textContent = 'Demo';
  showEvent(event);
  setRole('guest');
} else if (params.get('data')) {
  load(params.get('data'), false);
} else {
  home();
}
onAppData((data) => { if (!event) load(data, true); });
