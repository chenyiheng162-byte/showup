// Browser test: the built app inside a mock Circles host, headless Chrome. Nothing is signed or sent.
// Trust paths come from Gnosis mainnet (read-only). After the mock host "approves" a payment, the indexer row and
// the receipt for it are SIMULATED in the page, so the flow after payment can be tested without moving CRC.
// Run after `npm run build`. Needs Google Chrome; override the path with CHROME=...
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { createPublicClient, http, parseAbi, parseAbiItem, decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, parseUnits, toFunctionSelector } from 'viem';
import { gnosis } from 'viem/chains';
import { encodeCrcV2TransferData } from '@aboutcircles/sdk-utils';
import { HUB, TRUST_DAYS, makeEvent, encodeEvent, exportCheckins, payNote, trustIsLonger } from '../src/core.js';
import { buildTransfer, buildBatch, dryRun, trustExpiry } from '../src/chain.js';

const dist = new URL('../dist/', import.meta.url).pathname;
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
const chain = { rows: [], receipts: {} }; // simulated part of the chain
let sent = [];
let approve = false;
const TRUST_CALL = toFunctionSelector('trust(address,uint96)');
let pair; // live accounts used only to ask for real trust paths
const abi = parseAbi(['event StreamCompleted(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] amounts)']);
const trustEvent = parseAbi(['event Trust(address indexed truster, address indexed trustee, uint256 expiryTime)']);

function simulate({ from, to, amount, note }) {
  const n = Object.keys(chain.receipts).length + 1;
  const hash = `0x${n.toString(16).padStart(64, '0')}`;
  chain.rows.unshift({ blockNumber: 1000 + n, transactionIndex: 0, logIndex: -1, timestamp: Math.floor(Date.now() / 1000), transactionHash: hash, from: from.toLowerCase(), to: to.toLowerCase(), data: encodeCrcV2TransferData([note], 1) });
  const zero = `0x${'0'.repeat(64)}`;
  chain.receipts[hash] = { transactionHash: hash, status: '0x1', blockNumber: '0x1', blockHash: zero, transactionIndex: '0x0', from, to: HUB, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x1', contractAddress: null, type: '0x2', logsBloom: `0x${'0'.repeat(512)}`,
    logs: [{ address: HUB, topics: encodeEventTopics({ abi, eventName: 'StreamCompleted', args: { operator: from, from, to } }), data: encodeAbiParameters([{ type: 'uint256[]' }, { type: 'uint256[]' }], [[1n], [amount]]), blockNumber: '0x1', blockHash: zero, transactionHash: hash, transactionIndex: '0x0', logIndex: '0x0', removed: false }] };
  return hash;
}

/** The receipt of an approved Hub.trust call, with the expiry taken from the calldata the app built. */
function simulateTrust(from, data) {
  const { args: [trustee, expiry] } = decodeFunctionData({ abi: parseAbi(['function trust(address, uint96)']), data });
  const hash = simulate({ from, to: trustee, amount: 0n, note: 'trust' });
  chain.rows.shift(); // a trust is not a transfer
  Object.assign(chain.receipts[hash].logs[0], {
    topics: encodeEventTopics({ abi: trustEvent, args: { truster: from, trustee } }), data: encodeAbiParameters([{ type: 'uint256' }], [expiry]),
  });
  return hash;
}

/** One transaction that returns several deposits: one indexer row and one Hub event per guest. */
function simulateBatch(from, notes) {
  const made = notes.map((note) => {
    const paid = chain.rows.find((r) => r.data === encodeCrcV2TransferData([note.replace('showback', 'showup')], 1));
    return simulate({ from, to: getAddress(paid.from), amount: approve, note });
  });
  const [first] = made;
  for (const h of made.slice(1)) {
    chain.rows.find((r) => r.transactionHash === h).transactionHash = first;
    chain.receipts[first].logs.push(...chain.receipts[h].logs);
  }
  return first;
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  let body = '';
  for await (const part of req) body += part;
  const json = (x) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(x)); };
  if (path === '/sim/send') {
    const { from, to, transactions } = JSON.parse(body);
    sent.push(transactions);
    if (!approve) return json({ hash: null });
    if (transactions[0].data.startsWith(TRUST_CALL)) return json({ hash: simulateTrust(from, transactions[0].data) });
    const hex = transactions.map((t) => t.data).join('');
    const note = Buffer.from(/(73686f77(?:7570|6261636b)3a(?:[0-9a-f]{2}){49})/.exec(hex)[1], 'hex').toString();
    const all = [...hex.matchAll(/(73686f776261636b3a(?:[0-9a-f]{2}){49})/g)].map((m) => Buffer.from(m[1], 'hex').toString());
    if (all.length > 1) return json({ hash: simulateBatch(from, [...new Set(all)]) });
    return json({ hash: simulate({ from, to, amount: approve, note }) });
  }
  if (path === '/sim/rpc') {
    const one = (q) => {
      if (q.method === 'circles_getTransferData') {
        const [address, direction] = q.params;
        const rows = chain.rows.filter((r) => r[direction === 'sent' ? 'from' : 'to'] === address.toLowerCase());
        return { jsonrpc: '2.0', id: q.id, result: { results: rows, hasMore: false, nextCursor: null } };
      }
      if (q.method === 'circles_getProfileByAddressBatch') {
        return { jsonrpc: '2.0', id: q.id, result: q.params[0].map((a) => ({ name: a && getAddress(a) === pair.org ? 'Olga (example)' : 'Gil (example)' })) };
      }
      return { jsonrpc: '2.0', id: q.id, result: q.method === 'eth_blockNumber' ? '0x2' : chain.receipts[q.params[0]] ?? null };
    };
    const q = JSON.parse(body);
    return json(Array.isArray(q) ? q.map(one) : one(q));
  }
  if (path === '/host') {
    res.setHeader('content-type', 'text/html');
    return res.end(`<!doctype html><body style="margin:0"><iframe id="f" allow="clipboard-write" sandbox="allow-scripts allow-forms allow-same-origin allow-popups" style="width:100%;height:100vh;border:0"></iframe><script>
      const q = new URLSearchParams(location.search);
      addEventListener('message', async (e) => {
        const d = e.data, post = (m) => e.source.postMessage(m, '*');
        if (d.type === 'request_address') post(q.get('me') ? { type: 'wallet_connected', address: q.get('me') } : { type: 'wallet_disconnected' });
        if (d.type === 'send_transactions') {
          const r = await (await fetch('/sim/send', { method: 'POST', body: JSON.stringify({ from: q.get('me'), to: q.get('other'), transactions: d.transactions }) })).json();
          post(r.hash ? { type: 'tx_success', hashes: [r.hash], requestId: d.requestId } : { type: 'tx_rejected', reason: 'mock host: rejected', requestId: d.requestId });
        }
        if (d.type === 'request_create_account') { window.signupAsked = true; post({ type: 'auth_rejected', reason: 'mock host: closed', requestId: d.requestId }); }
      });
      document.getElementById('f').src = '/' + (q.get('query') || '');
    </script>`);
  }
  try {
    const file = join(dist, path === '/' ? 'index.html' : path);
    if (!file.startsWith(dist)) throw new Error('outside dist');
    const data = readFileSync(file);
    res.setHeader('content-type', types[extname(file)] || 'application/octet-stream');
    res.end(data);
  } catch { res.statusCode = 404; res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// Runs in every page before the app: routes only the simulated reads to the test server and offers a fake camera.
const inject = `(() => {
  const real = window.fetch.bind(window);
  window.fetch = (u, o) => {
    const b = typeof o?.body === 'string' ? o.body : '';
    return /"(circles_getTransferData|circles_getProfileByAddressBatch|eth_getTransactionReceipt|eth_blockNumber)"/.test(b) ? real('/sim/rpc', { method: 'POST', body: b }) : real(u, o);
  };
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 480;
  const paint = () => { const g = canvas.getContext('2d'); g.fillStyle = '#ddd'; g.fillRect(0, 0, 480, 480); if (window.held) g.drawImage(window.held, 90, 90, 300, 300); };
  setInterval(paint, 60);
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => canvas.captureStream(15) } });
})()`;

// Pick a real pair that the pathfinder can serve in both directions, so payment and return can be built.
const client = createPublicClient({ chain: gnosis, transport: http('https://rpc.aboutcircles.com/') });
const head = await client.getBlockNumber();
const streams = parseAbiItem('event StreamCompleted(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] amounts)');
const logs = [];
const PRICE = parseUnits('0.05', 18);
// A found path can still revert on chain, so the pair must also pass a dry run both ways.
const works = async (a, b) => {
  try { return (await dryRun(a, b, await buildTransfer(a, b, PRICE, 'test'))) === PRICE; } catch { return false; }
};
const tried = new Set();
for (let end = head; !pair && head - end < 100_000n; end -= 5000n) {
  const part = (await client.getLogs({ address: HUB, fromBlock: end - 4999n, toBlock: end, event: streams })).reverse();
  logs.push(...part);
  for (const { args: { from, to } } of part) {
    if (from === to || tried.has(from + to)) continue;
    tried.add(from + to);
    if (await works(from, to) && await works(to, from)) { pair = { guest: getAddress(from), org: getAddress(to) }; break; }
  }
}
assert.ok(pair, 'no live pair with trust paths both ways');
// A sender with two reachable receivers, for the batch return.
let trio;
const people = [...new Set(logs.flatMap((l) => [l.args.from, l.args.to]))];
for (const from of [pair.org, pair.guest, ...people].slice(0, 14)) {
  const plan = await buildBatch(from, people.filter((a) => a !== from).slice(0, 8).map((to) => ({ to, amount: PRICE, note: 'test' })));
  if (plan.items.length > 1) { trio = { org: getAddress(from), guests: plan.items.slice(0, 2).map((i) => getAddress(i.to)) }; break; }
}
assert.ok(trio, 'no live account that can pay two others');
// A real trust on chain that runs longer than the 30 days the button would set.
let longTrust;
for (let end = head; !longTrust && head - end < 100_000n; end -= 5000n) {
  for (const { args: { truster, trustee } } of await client.getLogs({ address: HUB, fromBlock: end - 4999n, toBlock: end, event: trustEvent[0] })) {
    if (truster !== trustee && trustIsLonger(await trustExpiry(truster, trustee))) { longTrust = { truster: getAddress(truster), trustee: getAddress(trustee) }; break; }
  }
}
assert.ok(longTrust, 'no live long trust');

const profile = mkdtempSync(join(tmpdir(), 'showup-'));
const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ['--headless=new', '--disable-gpu', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=420,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let ws;
try {
  const port = await new Promise((resolve, reject) => {
    let err = '';
    chrome.stderr.on('data', (d) => { err += d; const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(err); if (m) resolve(m[1]); });
    chrome.on('exit', () => reject(new Error(err)));
  });
  const [target] = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter((t) => t.type === 'page');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const waiting = new Map();
  const problems = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    waiting.get(m.id)?.(m);
    if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description);
  };
  const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: inject });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 2, mobile: false });
  const run = async (expr) => {
    const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description);
    return r.result.result.value;
  };
  const app = (body) => run(`(() => { const w = document.getElementById('f')?.contentWindow ?? window; const d = w.document; const $ = (i) => d.getElementById(i); ${body} })()`);
  const until = async (body, label, tries = 150) => {
    for (let i = 0; i < tries; i++) { if (await app(body).catch(() => false)) return; await new Promise((r) => setTimeout(r, 200)); }
    throw new Error(`timeout: ${label} | status: ${await app(`return $('status')?.textContent`)} | ${problems.join('\n')}`);
  };
  const go = async (url) => { await cdp('Page.navigate', { url }); await new Promise((r) => setTimeout(r, 800)); };
  const host = (q) => go(`${base}/host?${new URLSearchParams(q)}`);
  // Profile names are invented by the test server. Published screenshots must not show the real accounts behind the test pair.
  const shot = async (name) => {
    await app(`for (const [a, b] of ${JSON.stringify([[pair.org, '0x1111…1111'], [pair.guest, '0x2222…2222']])}) {
      const walk = d.createTreeWalker(d.body, 4); let n;
      while ((n = walk.nextNode())) { n.data = n.data.replaceAll(a, b).replaceAll(a.slice(0, 6) + '…' + a.slice(-4), b); }
    }
    w.scrollTo(0, ${name === 'organizer' ? 'd.body.scrollHeight' : 0});`);
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(new URL(`../screenshots/${name}.png`, import.meta.url), Buffer.from((await cdp('Page.captureScreenshot')).result.data, 'base64'));
  };

  /** These parts (a QR code and the button under it) are on screen, and no message lies on top of them. */
  const clear = async (label, parts = ['.ticket .qr', '.ticket button']) => {
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(await app(`return ${JSON.stringify(parts)}.flatMap((q) => {
      const e = d.querySelector(q), b = e.getBoundingClientRect();
      if (b.top < 0 || b.bottom > w.innerHeight) return [q + ' is off screen: ' + Math.round(b.top) + '..' + Math.round(b.bottom)];
      return [0.05, 0.5, 0.95].filter((f) => d.elementFromPoint(b.left + b.width / 2, b.top + b.height * f) !== e).map((f) => q + ' is covered at ' + f);
    })`), [], label);
  };

  // 1. organizer creates an event
  await host({ me: pair.org, other: pair.guest });
  await until(`return $('badge').textContent.startsWith('0x')`, 'wallet');
  await shot('home');
  await app(`$('title').value = 'Community dinner'; $('place').value = 'Kitchen, 2nd floor'; $('price').value = '0.05'; $('cap').value = '1'; $('create-form').requestSubmit();`);
  await until(`return $('ev-seats').textContent === '1 of 1 places left' && !$('organizer').classList.contains('hidden')`, 'event created');
  await until(`return $('qr').naturalWidth > 0`, 'invite QR code');
  await clear('invite after creating an event', ['#qr', '#copy-link']);
  const inner = new URL(new URL(await app(`return $('link').value`)).searchParams.get('url'));
  const query = inner.search;
  const door = new URL(await app(`return $('open-door').href`));
  console.log('ok organizer creates an event and gets the event link and the door link');

  // 2. guest: rejected payment leaves nothing behind, then an approved one makes a ticket
  await host({ me: pair.guest, other: pair.org, query });
  await until(`return $('buy').textContent === 'Pay deposit · 0.05 CRC' && !$('buy').disabled`, 'guest view');
  await until(`return $('ev-to').textContent.startsWith('Olga')`, 'profile name');
  const terms = await app(`return $('deposit-terms').innerText`);
  for (const part of ['If you come:', 'no fixed date', 'If you do not come or cancel:', 'may keep it', 'slightly smaller', 'about 0.0', 'not into an escrow']) assert.ok(terms.includes(part), `before paying the page must say: ${part}`);
  assert.ok(await app(`return $('deposit-terms').compareDocumentPosition($('buy')) & 4`), 'the terms stand above the pay button');
  await shot('rsvp');
  await app(`$('buy').click()`);
  await until(`return $('status').textContent.includes('mock host: rejected')`, 'rejection');
  assert.equal(await app(`return d.querySelectorAll('.ticket').length`), 0);
  assert.ok(sent.at(-1).some((t) => t.to.toLowerCase() === HUB.toLowerCase() && t.data.includes(Buffer.from('showup:').toString('hex'))));
  console.log('ok deposit is one annotated Hub transfer in', sent.at(-1).length, 'call(s); a rejected one makes no ticket');
  approve = PRICE;
  await app(`$('buy').click()`);
  await until(`return d.querySelector('.ticket .qr')?.naturalWidth > 0 && $('status').textContent.startsWith('Paid')`, 'ticket');
  await clear('real ticket');
  assert.ok(await app(`return $('buy').classList.contains('hidden')`), 'a guest with a ticket sees no sold-out button');
  await app(`w.navigator.clipboard.writeText = async (t) => { w.copied = t; }; d.querySelector('.ticket button').click();`);
  await until(`return w.copied`, 'ticket link');
  const ticket = await app(`return w.copied`);
  assert.match(ticket, /#t=[0-9a-f]{32}$/);
  await shot('ticket');
  console.log('ok approved deposit (simulated receipt) becomes a QR ticket; the event shows as sold out');

  // 3. the same ticket link works in another browser (storage cleared)
  await run('localStorage.clear()');
  await go(ticket);
  await until(`return d.querySelector('.ticket .qr')?.naturalWidth > 0`, 'ticket from link');
  const qr = await app(`return d.querySelector('.ticket .qr').src`);
  console.log('ok ticket link restores the ticket on another device');

  // 4. door: real scan loop reading the QR image from a fake camera
  await go(base + door.pathname + door.search);
  await until(`return $('door-total').textContent === 'of 1 guests are here'`, 'door list');
  await app(`$('scan').click()`);
  await until(`return !$('video').classList.contains('hidden') && $('scan').textContent === 'Stop camera'`, 'camera');
  await run(`(async () => { const i = new Image(); i.src = ${JSON.stringify(qr)}; await i.decode(); window.held = i; })()`);
  await until(`return $('verdict-main').textContent === '✓ Let them in' && $('door-count').textContent === '1'`, 'scan accepted');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await app(`return $('verdict-main').textContent`), '✓ Let them in', 'holding the ticket still must not turn into a second scan');
  await shot('door');
  await run('window.held = null');
  await new Promise((r) => setTimeout(r, 3300));
  await run(`(async () => { const i = new Image(); i.src = ${JSON.stringify(qr)}; await i.decode(); window.held = i; })()`);
  await until(`return $('verdict-sub').textContent.includes('Already checked in')`, 'second scan refused');
  await app(`w.navigator.clipboard.writeText = async (t) => { w.copied = t; }; $('copy-checkins').click();`);
  await until(`return w.copied`, 'check-in code');
  const code = await app(`return w.copied`);
  console.log('ok camera scan lets the guest in once and refuses the second scan');

  // 5. organizer brings the check-in and returns the deposit
  await run('localStorage.clear()');
  await host({ me: pair.org, other: pair.guest, query });
  await until(`return d.querySelector('#guests button')?.textContent.startsWith('Return')`, 'guest row');
  await app(`$('import').value = ${JSON.stringify(code)}; $('import-form').requestSubmit();`);
  await until(`return $('summary').textContent === '1 paid · 1 checked in · 0 returned'`, 'check-in imported');
  await until(`return $('guests').textContent.includes('Gil')`, 'guest name');
  await shot('organizer');
  await app(`d.querySelector('#guests button').click()`);
  await until(`return $('summary').textContent === '0 paid · 0 checked in · 1 returned' && $('status').textContent.startsWith('Returned')`, 'return');
  assert.ok(sent.at(-1).some((t) => t.data.includes(Buffer.from('showback:').toString('hex'))));
  assert.equal(await app(`return d.querySelectorAll('#guests button').length`), 0);
  console.log('ok deposit return is an annotated transfer and cannot be clicked twice');

  // 5b. two checked-in guests, one wallet confirmation (the batch is really simulated on mainnet state first)
  const party = makeEvent({ to: trio.org, title: 'Batch', place: '', start: Math.floor(Date.now() / 1000) + 3600, price: '0.05', cap: 5, deposit: true });
  const hashes = ['a'.repeat(32), 'b'.repeat(32)];
  trio.guests.forEach((g, i) => simulate({ from: g, to: trio.org, amount: PRICE, note: payNote(party.id, hashes[i]) }));
  await host({ me: trio.org, other: trio.guests[0], query: `?data=${encodeURIComponent(encodeEvent(party))}` });
  await until(`return $('summary').textContent.startsWith('2 paid')`, 'two guests');
  assert.ok(await app(`return $('return-all').classList.contains('hidden') && !$('batch-hint').classList.contains('hidden')`), 'no batch button before check-in, but a line that says when it comes');
  await app(`$('import').value = ${JSON.stringify(exportCheckins(party.id, Object.fromEntries(hashes.map((h) => [h, 1]))))}; $('import-form').requestSubmit();`);
  await until(`return $('return-all').textContent.startsWith('Return 2 deposits at once')`, 'batch button');
  assert.ok(await app(`return $('batch-hint').classList.contains('hidden')`));
  const before = sent.length;
  await app(`$('return-all').click()`);
  await until(`return $('summary').textContent === '2 paid · 2 checked in · 2 returned' && $('status').textContent === 'Returned 2 deposits.'`, 'batch return');
  assert.equal(sent.length, before + 1);
  console.log('ok two deposits go back in one confirmation,', sent.at(-1).length, 'calls');

  // 5c. the trust button never shortens a trust that already runs longer; both checks read the real Hub
  const calls = sent.length;
  const allow = (friend) => app(`$('friend').value = '${friend}'; $('trust-form').requestSubmit();`);
  const own = makeEvent({ to: longTrust.truster, title: 'Trust', place: '', start: Math.floor(Date.now() / 1000) + 3600, price: '0.05', cap: 5, deposit: true });
  await host({ me: longTrust.truster, other: longTrust.trustee, query: `?data=${encodeURIComponent(encodeEvent(own))}` });
  await until(`return !$('organizer').classList.contains('hidden')`, 'organizer of the trust test');
  await allow(longTrust.trustee);
  await until(`return $('status').textContent.startsWith('You already trust this address') && $('status').textContent.includes('nothing was sent')`, 'long trust left alone');
  assert.equal(sent.length, calls, 'the wallet was not asked');
  await allow('0x000000000000000000000000000000000000bEEF');
  await until(`return $('status').textContent === 'Trust confirmed for ${TRUST_DAYS} days. Your guest can try again.'`, 'new trust');
  assert.equal(sent.length, calls + 1);
  assert.equal(sent.at(-1).length, 1);
  assert.equal(sent.at(-1)[0].to, HUB);
  approve = false;
  await allow('0x000000000000000000000000000000000000bEEF');
  await until(`return $('status').textContent.includes('mock host: rejected')`, 'rejected trust');
  console.log('ok a longer trust on chain is left alone, a new one is one Hub call');

  // 6. no trust path, signed out, damaged link, demo
  approve = false;
  await host({ me: '0x000000000000000000000000000000000000bEEF', other: pair.org, query });
  await until(`return !$('buy').disabled`, 'stranger view');
  await app(`$('buy').click()`);
  await until(`return $('status').className.includes('error')`, 'no-path error');
  assert.ok((await app(`return $('status').textContent`)).includes('Nothing was paid') && !(await app(`return $('copy-ask').classList.contains('hidden')`)));
  await host({ query });
  await until(`return !$('signup').classList.contains('hidden') && $('buy').disabled && !$('signin-hint').classList.contains('hidden')`, 'signed-out view');
  await app(`$('signup').click()`);
  await until(`return $('status').textContent.includes('mock host: closed')`, 'signup');
  await host({});
  await until(`return $('badge').textContent === 'Not signed in'`, 'signed-out home');
  await app(`$('title').value = 'x'; $('create-form').requestSubmit();`);
  await until(`return $('status').textContent.startsWith('Sign in to Circles first')`, 'signed-out create');
  // Outside Circles the form could only end in an error, so the page offers the demo and the way in.
  await go(`${base}/`);
  await until(`return !$('outside').classList.contains('hidden') && $('create-form').classList.contains('hidden')`, 'home outside Circles');
  assert.equal(await app(`return new URL($('enter').href).searchParams.get('url')`), `${base}/`);
  // A shared event link opened in a plain browser leads into Circles instead of ending at a greyed-out button.
  const later = makeEvent({ to: pair.org, title: 'Plain browser', place: '', start: Math.floor(Date.now() / 1000) + 3600, price: '0.05', cap: 3, deposit: true });
  await go(`${base}/?data=${encodeURIComponent(encodeEvent(later))}`);
  await until(`return !$('open-circles').classList.contains('hidden') && $('signin-hint').classList.contains('hidden') && $('buy').classList.contains('hidden') && $('ev-seats').textContent === '3 of 3 places left'`, 'event link outside Circles');
  const way = new URL(new URL(await app(`return $('open-circles').href`)).searchParams.get('url'));
  assert.equal(way.searchParams.get('data'), encodeEvent(later), 'the link keeps the event');
  const past = makeEvent({ to: pair.org, title: 'Past', place: '', start: Math.floor(Date.now() / 1000) - 86400, price: '0.05', cap: 3, deposit: true }, 0);
  await go(`${base}/?data=${encodeURIComponent(encodeEvent(past))}`);
  await until(`return $('buy').textContent === 'This event is over' && $('open-circles').classList.contains('hidden')`, 'past event outside Circles');
  await go(`${base}/?data=broken`);
  await until(`return $('status').textContent.includes('damaged') && !$('home').classList.contains('hidden')`, 'damaged link');
  const frames = [];
  const film = async (seconds, caption) => {
    await new Promise((r) => setTimeout(r, 350));
    await app(`const bar = d.createElement('div'); bar.id = 'caption'; bar.textContent = ${JSON.stringify(caption)}; bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;padding:18px 12px;background:#0e0e0e;color:#fff;font:600 19px system-ui;text-align:center;z-index:9'; d.body.append(bar);`);
    frames.push({ seconds, png: (await cdp('Page.captureScreenshot')).result.data });
    await app(`$('caption').remove();`);
  };
  await go(`${base}/?demo=1`);
  await until(`return $('buy').textContent === 'Pay deposit · 5 CRC' && !$('buy').disabled`, 'demo guest');
  await film(4, '1. A guest opens the event');
  await app(`$('buy').click()`);
  await until(`return d.querySelector('.ticket .qr')?.naturalWidth > 0`, 'demo ticket');
  assert.equal(await app(`return $('status').textContent`), 'Ticket ready. Next, show it at the door.');
  for (const [width, height] of [[375, 812], [1280, 800], [420, 900]]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
    await go(`${base}/?demo=1`);
    await until(`return $('buy').textContent === 'Pay deposit · 5 CRC' && !$('buy').disabled`, 'demo guest again');
    await app(`$('buy').click()`);
    await until(`return d.querySelector('.ticket .qr')?.naturalWidth > 0`, 'demo ticket again');
    await clear(`demo ticket at ${width} px`);
  }
  await app(`d.body.style.paddingBottom = '80px'; w.scrollBy(0, 80)`); // room for the caption
  await film(4, 'The deposit becomes a QR ticket');
  await app(`d.querySelector('.ticket button').click()`);
  await until(`return $('door-total').textContent === 'of 6 guests are here' && $('verdict-sub').textContent.startsWith('You (demo guest)')`, 'demo ticket scanned');
  assert.equal(await app(`return w.scrollY`), 0, 'a new role starts at the top');
  assert.equal(await app(`return $('door-count').textContent`), '3', 'two invented guests came before you');
  await film(4, '2. At the door: the ticket gets in');

  await app(`d.querySelector('[data-demo=forged]').click()`);
  await until(`return $('verdict-sub').textContent.includes('No payment found')`, 'demo forged');
  await film(3, 'A forged ticket is refused');
  await app(`d.querySelector('[data-demo=ok]').click()`);
  await until(`return $('door-count').textContent === '4'`, 'demo ok');
  await shot('demo');
  await app(`d.querySelector('[data-demo=again]').click()`);
  await until(`return $('verdict-sub').textContent.includes('Already checked in')`, 'demo again');
  await film(3, 'The same ticket does not work twice');
  await app(`$('demo-to-organizer').click()`);
  await until(`return $('return-all').textContent.startsWith('Return 4 deposits at once')`, 'demo organizer');
  assert.ok(await app(`return !$('link').offsetParent && !$('open-door').offsetParent`), 'demo must not offer a real event link');
  await shot('demo-organizer');
  await app(`$('guests').closest('.card').scrollIntoView({ block: 'center' })`);
  await film(4, '3. The organizer sees who came');
  await app(`$('return-all').click()`);
  await until(`return $('summary').textContent === '6 paid · 4 checked in · 4 returned'`, 'demo returns');
  await app(`$('status').classList.add('hidden')`);
  await film(4, 'Deposits go back in one confirmation');
  // Someone who only taps 1, 2, 3 still meets the batch return.
  for (const [width, height] of [[360, 640], [375, 667], [1280, 720], [420, 900]]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
    await go(`${base}/?demo=1`);
    await app(`for (const r of ['door', 'organizer']) d.querySelector('[data-role=' + r + ']').click()`);
    await until(`return $('return-all').offsetParent && $('return-all').textContent.startsWith('Return 2 deposits at once')`, 'batch return after 1, 2, 3');
    await clear(`batch return at ${width}x${height}`, ['#return-all']);
  }
  if (process.env.FRAMES) writeFileSync(process.env.FRAMES, JSON.stringify(frames));
  console.log('ok no-path help, signed-out view, damaged link and demo');

  await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false });
  for (const u of ['/', '/?demo=1', `/${query}`]) {
    await go(base + u);
    assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'), `sideways scroll at 320 px on ${u}`);
  }
  assert.deepEqual(problems, []);
  console.log('ok no sideways scroll at 320 px, no uncaught errors');
} finally {
  ws?.close();
  chrome.kill();
  server.close();
  await new Promise((r) => setTimeout(r, 500));
  rmSync(profile, { recursive: true, force: true });
}
process.exit(0);
