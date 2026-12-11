// Unit tests with stand-in Fiber nodes. They check the store's rules only.
// They are not Fiber evidence: real payments are exercised by test/fiber.e2e.mjs.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { failureReason, invoiceMatches, rpc } from '../fiber.mjs';
import { store } from '../store.mjs';
import { service } from '../server.mjs';

const app = dirname(dirname(fileURLToPath(import.meta.url)));
const sellerToken = 'seller-ledger-token-24chars';
const rpcToken = 'rpc-node-token-do-not-log-24';
const fast = { settleWaitMs: 1, settleTries: 2 };

function invoiceFor(amount, hash, n, currency = 'Fibd') {
  return { invoice_address: `${currency === 'Fibd' ? 'fibd' : 'fibb'}${amount}1qq${'z'.repeat(n)}`,
    invoice: { currency, amount: `0x${BigInt(amount).toString(16)}`, data: { payment_hash: hash, attrs: [] } } };
}

function world() {
  const calls = [];
  const invoices = new Map();
  const payments = new Map();
  const flags = { send: 'accept', cancel: true, reuseHash: false };
  let n = 0;
  const seller = async (method, params) => {
    calls.push(`seller:${method}`);
    if (method === 'new_invoice') {
      n += 1;
      const hash = flags.reuseHash && invoices.size ? [...invoices.keys()][0] : `0x${n.toString(16).padStart(64, '0')}`;
      const made = invoiceFor(BigInt(params.amount).toString(), hash, n);
      invoices.set(hash, { ...made, status: 'Open' });
      return made;
    }
    const row = invoices.get(params.payment_hash);
    if (!row) throw new Error('missing invoice');
    if (method === 'cancel_invoice') {
      if (!flags.cancel) throw new Error('seller unreachable');
      if (row.status === 'Open') row.status = 'Cancelled';
    }
    return row;
  };
  const wallet = async (method, params) => {
    calls.push(`wallet:${method}`);
    if (method === 'send_payment') {
      if (flags.send === 'reject') throw Object.assign(new Error('rejected'), { rejected: true, detail: 'Insufficient balance' });
      if (flags.send === 'drop') throw new Error('socket closed');
      return { status: 'Created' };
    }
    if (!payments.has(params.payment_hash)) throw new Error('missing payment');
    return { payment_hash: params.payment_hash, ...payments.get(params.payment_hash) };
  };
  const set = (order, invoiceStatus, walletStatus, failed_error) => {
    invoices.get(order.paymentHash).status = invoiceStatus;
    if (walletStatus) payments.set(order.paymentHash, { status: walletStatus, failed_error });
  };
  return { calls, invoices, payments, flags, seller, wallet, set, count: name => calls.filter(c => c === name).length };
}

async function direct(run) {
  const dir = await mkdtemp(join(tmpdir(), 'pocket-folio-'));
  const nodes = world();
  const db = store(join(dir, 'store.sqlite'), nodes.seller, { channel: nodes.wallet }, fast);
  try { await run(db, nodes, db.session().buyer); }
  finally { db.close(); await rm(dir, { recursive: true, force: true }); }
}

test('unlocks only when the seller invoice is Paid and the paying wallet reports Success', () => direct(async (db, nodes, buyer) => {
  const order = await db.order(buyer, 'signal');
  assert.equal((await db.pay(order.id, 'channel')).status, 'processing');
  for (const [invoice, wallet] of [['Open', 'Created'], ['Received', 'Inflight'], ['Paid', 'Inflight'], ['Open', 'Success'], ['Received', 'Success']]) {
    nodes.set(order, invoice, wallet);
    assert.equal((await db.poll(order.id)).status, 'processing', `${invoice}/${wallet}`);
    assert.deepEqual(db.owned(buyer), []);
  }
  nodes.set(order, 'Paid', 'Success');
  const paid = await db.poll(order.id);
  assert.equal(paid.status, 'paid');
  assert.equal(paid.invoiceStatus, 'Paid');
  assert.equal(paid.walletStatus, 'Success');
  assert.deepEqual(db.owned(buyer), ['signal']);
}));

test('never sends, charges or grants twice', () => direct(async (db, nodes, buyer) => {
  const [a, b] = await Promise.all([db.order(buyer, 'signal'), db.order(buyer, 'signal')]);
  assert.equal(a.id, b.id);
  assert.equal(nodes.count('seller:new_invoice'), 1);
  nodes.set(a, 'Paid', 'Success');
  const results = await Promise.all([db.pay(a.id, 'channel'), db.pay(a.id, 'channel'), db.poll(a.id)]);
  assert.ok(results.every(r => r.id === a.id));
  assert.equal((await db.pay(a.id, 'channel')).status, 'paid');
  assert.equal(nodes.count('wallet:send_payment'), 1);
  assert.equal((await db.order(buyer, 'signal')).id, a.id);
  assert.equal(nodes.count('seller:new_invoice'), 1);
  const ledger = db.ledger();
  assert.equal(ledger.entitlements.length, 1);
  assert.deepEqual(ledger.summary, { paidOrders: 1, receivedShannons: '100000000' });
}));

test('a failed wallet payment cancels the invoice and never unlocks', () => direct(async (db, nodes, buyer) => {
  const order = await db.order(buyer, 'tide');
  nodes.payments.set(order.paymentHash, { status: 'Failed', failed_error: 'Failed to build route 0xsecretpreimage' });
  const failed = await db.pay(order.id, 'channel');
  assert.equal(failed.status, 'failed');
  assert.equal(nodes.invoices.get(order.paymentHash).status, 'Cancelled');
  assert.equal(JSON.stringify(failed).includes('secretpreimage'), false);
  nodes.set(order, 'Paid', 'Success');
  assert.equal((await db.poll(order.id)).status, 'failed');
  assert.deepEqual(db.owned(buyer), []);
  const next = await db.order(buyer, 'tide');
  assert.notEqual(next.id, order.id);
  assert.notEqual(next.paymentHash, order.paymentHash);
}));

test('a rejected send fails the order; a dropped connection does not resend', () => direct(async (db, nodes, buyer) => {
  nodes.flags.send = 'reject';
  const rejected = await db.pay((await db.order(buyer, 'signal')).id, 'channel');
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.reason, /no channel capacity/);
  nodes.flags.send = 'drop';
  const unsure = await db.order(buyer, 'signal');
  assert.equal((await db.pay(unsure.id, 'channel')).status, 'processing');
  assert.equal((await db.pay(unsure.id, 'channel')).status, 'processing');
  assert.equal(nodes.count('wallet:send_payment'), 2);
  assert.deepEqual(db.owned(buyer), []);
}));

test('an order is not marked failed until the seller confirms the invoice is cancelled', () => direct(async (db, nodes, buyer) => {
  const order = await db.order(buyer, 'signal');
  nodes.flags.cancel = false;
  nodes.payments.set(order.paymentHash, { status: 'Failed', failed_error: 'no route' });
  assert.equal((await db.pay(order.id, 'channel')).status, 'processing');
  nodes.flags.cancel = true;
  assert.equal((await db.poll(order.id)).status, 'failed');
}));

test('expired and unpaid invoices stay locked; an invoice paid from outside unlocks once', () => direct(async (db, nodes, buyer) => {
  const stale = await db.order(buyer, 'signal');
  nodes.set(stale, 'Expired');
  assert.equal((await db.poll(stale.id)).status, 'expired');
  const order = await db.order(buyer, 'signal');
  nodes.set(order, 'Received');
  assert.equal((await db.poll(order.id)).status, 'pending');
  assert.deepEqual(db.owned(buyer), []);
  nodes.set(order, 'Paid');
  assert.equal((await db.poll(order.id)).status, 'paid');
  assert.equal((await db.poll(order.id)).status, 'paid');
  assert.equal(db.ledger().entitlements.length, 1);
}));

test('a reused payment hash and a mismatched invoice are refused', () => direct(async (db, nodes, buyer) => {
  const order = await db.order(buyer, 'signal');
  nodes.set(order, 'Expired');
  await db.poll(order.id);
  nodes.flags.reuseHash = true;
  await assert.rejects(db.order(buyer, 'signal'), error => error.code === 409);
  const good = invoiceFor('100000000', `0x${'1'.repeat(64)}`, 3);
  assert.equal(invoiceMatches(good, '100000000'), true);
  assert.equal(invoiceMatches(good, '200000000'), false);
  assert.equal(invoiceMatches(good, '100000000', `0x${'2'.repeat(64)}`), false);
  assert.equal(invoiceMatches(invoiceFor('100000000', `0x${'1'.repeat(64)}`, 3, 'Fibb'), '100000000'), false);
  const udt = structuredClone(good);
  udt.invoice.data.attrs.push({ udt_script: '0x00' });
  assert.equal(invoiceMatches(udt, '100000000'), false);
  assert.throws(() => rpc('http://example.com:8227'));
  assert.throws(() => rpc('https://127.0.0.1:8227'));
  await assert.rejects(rpc('http://127.0.0.1:9')('open_channel', {}), /not used by the store/);
  assert.equal(failureReason('0xabc secret').includes('secret'), false);
}));

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const stop = server => new Promise(resolve => server.close(resolve));
function client(getPort) {
  let cookie = '';
  return async (path, { method = 'GET', json, token, headers = {}, fresh = false } = {}) => {
    const response = await fetch(`http://127.0.0.1:${getPort()}${path}`, { method,
      headers: { ...(json && { 'content-type': 'application/json' }), ...(cookie && !fresh && { cookie }),
        ...(token && { authorization: `Bearer ${token}` }), ...headers },
      body: json && JSON.stringify(json) });
    const set = /fiber_buyer=[0-9a-f]{64}/.exec(response.headers.get('set-cookie') || '');
    if (set && !fresh) cookie = set[0];
    const text = await response.text();
    return { status: response.status, text, body: text.startsWith('{') ? JSON.parse(text) : text,
      cookie: response.headers.get('set-cookie') || '' };
  };
}

test('HTTP: restore, isolation between browsers, seller auth and local-only access', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pocket-folio-'));
  const nodes = world();
  const make = wallets => service({ dbPath: join(dir, 'store.sqlite'), seller: nodes.seller, wallets, sellerToken, settle: fast });
  let server = make({ channel: nodes.wallet });
  let port = await listen(server);
  const alice = client(() => port);
  try {
    const session = await alice('/api/session');
    assert.match(session.cookie, /HttpOnly; SameSite=Strict/);
    assert.deepEqual(session.body, { owned: [], orders: [], demoPayer: true, demoWallets: ['channel'] });
    const order = (await alice('/api/orders', { method: 'POST', json: { storyId: 'signal' } })).body;
    assert.equal(order.buyer, undefined);
    assert.equal((await alice('/api/session')).body.orders[0].id, order.id);
    assert.equal((await alice('/api/stories/signal')).status, 403);
    assert.equal((await alice(`/api/orders/${order.id}/pay`, { method: 'POST', json: { wallet: 'other' } })).status, 400);
    assert.equal((await alice(`/api/orders/${order.id}/pay`, { method: 'POST', json: { amount: 1 } })).status, 400);
    nodes.set(order, 'Paid', 'Success');
    assert.equal((await alice(`/api/orders/${order.id}/pay`, { method: 'POST', json: {} })).body.status, 'paid');
    const story = await alice('/api/stories/signal');
    assert.equal(story.text, await readFile(join(app, 'content', 'signal.json'), 'utf8'));
    assert.equal((await alice('/api/stories/tide')).status, 403);

    const bob = client(() => port);
    assert.deepEqual((await bob('/api/session')).body.owned, []);
    assert.equal((await bob('/api/stories/signal')).status, 403);
    assert.equal((await bob(`/api/orders/${order.id}`)).status, 404);
    assert.equal((await bob(`/api/orders/${order.id}/pay`, { method: 'POST', json: {} })).status, 404);

    assert.equal((await bob('/api/seller/ledger')).status, 401);
    assert.equal((await bob('/api/seller/ledger', { token: 'wrong-token-wrong-token-wrong' })).status, 401);
    const ledger = await bob('/api/seller/ledger', { token: sellerToken });
    assert.equal(ledger.body.orders.length, 1);
    assert.equal(ledger.text.includes('buyer'), false);

    assert.equal((await bob('/content/signal.json')).status, 404);
    assert.equal((await bob('/..%2fcontent%2fsignal.json')).status, 404);
    assert.equal((await bob('/api/session', { headers: { 'x-forwarded-for': '203.0.113.8' } })).status, 403);
    assert.equal((await bob('/api/session', { headers: { origin: 'https://example.com' } })).status, 403);
    assert.equal((await bob('/api/orders', { method: 'POST', json: { storyId: 'nope' } })).status, 400);

    await stop(server);
    server = make({});
    port = await listen(server);
    assert.deepEqual((await alice('/api/session')).body.owned, ['signal']);
    assert.equal((await alice('/api/stories/signal')).status, 200);
    const locked = (await alice('/api/orders', { method: 'POST', json: { storyId: 'tide' } })).body;
    assert.equal((await alice(`/api/orders/${locked.id}/pay`, { method: 'POST', json: {} })).status, 403);
    assert.equal(nodes.count('wallet:send_payment'), 1);
  } finally {
    await stop(server);
    await rm(dir, { recursive: true, force: true });
  }
});

test('the process binds loopback only and logs no tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pocket-folio-'));
  const child = spawn(process.execPath, ['server.mjs'], { cwd: app, env: {
    PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', STORE_DB: join(dir, 'store.sqlite'), DEMO_PAYER: '1',
    SELLER_TOKEN: sellerToken, SELLER_RPC_TOKEN: rpcToken, PAYER_RPC_TOKEN: rpcToken,
    SELLER_RPC_URL: 'http://127.0.0.1:9', PAYER_RPC_URL: 'http://[::1]:9' } });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start: ${output}`)), 5000);
      child.stdout.on('data', () => {
        const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      child.on('exit', code => reject(new Error(`exited ${code}: ${output}`)));
    });
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/session`)).status, 200);
    const down = await fetch(`http://127.0.0.1:${port}/api/orders`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: '{"storyId":"signal"}' });
    assert.equal(down.status, 503);
    assert.equal(output.includes(sellerToken), false);
    assert.equal(output.includes(rpcToken), false);
    const sockets = await new Promise(resolve => {
      const probe = spawn('ss', ['-ltn']);
      let text = '';
      probe.stdout.on('data', chunk => { text += chunk; });
      probe.on('close', () => resolve(text));
    });
    assert.match(sockets, new RegExp(`127\\.0\\.0\\.1:${port}\\b`));
    assert.doesNotMatch(sockets, new RegExp(`(0\\.0\\.0\\.0|\\*|\\[::\\]):${port}\\b`));
  } finally {
    child.kill('SIGTERM');
    await rm(dir, { recursive: true, force: true });
  }
});
