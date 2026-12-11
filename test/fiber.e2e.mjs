// Real-Fiber end-to-end check. Needs the local devnet from rail/ to be running.
// Every payment here is a real Fiber payment between local devnet nodes. Nothing is stubbed.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { rpc } from '../fiber.mjs';
import { service } from '../server.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const env = process.env;
const urls = {
  ckb: env.CKB_RPC_URL || 'http://127.0.0.1:8114',
  seller: env.SELLER_RPC_URL || 'http://127.0.0.1:21715',
  channel: env.PAYER_RPC_URL || 'http://127.0.0.1:21714',
  noChannel: env.PAYER_NO_CHANNEL_RPC_URL || 'http://127.0.0.1:21716',
};
const CKB = 100000000n;
const sellerToken = randomBytes(24).toString('hex');
const steps = [];
const step = (name, facts) => { steps.push({ name, ...facts }); console.log(`ok  ${name}`); };

async function node(url, method, params = []) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/, 'loopback RPC only');
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return response.json();
}
const result = async (...args) => {
  const reply = await node(...args);
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  return reply.result;
};
async function readyChannel(url) {
  const { channels } = await result(url, 'list_channels', [{}]);
  const ready = channels.filter(c => c.state?.state_name === 'ChannelReady');
  assert.equal(ready.length, 1, `expected one ready channel on ${url}`);
  return { id: ready[0].channel_id, local: BigInt(ready[0].local_balance), remote: BigInt(ready[0].remote_balance) };
}
const sellerBalance = async () => (await readyChannel(urls.seller)).local;
const until = async (read, done, tries = 40) => {
  let value;
  for (let i = 0; i < tries; i += 1) {
    value = await read();
    if (done(value)) return value;
    await new Promise(r => setTimeout(r, 500));
  }
  return value;
};

function start(dbPath) {
  const server = service({ dbPath, seller: rpc(urls.seller), sellerToken,
    wallets: { channel: rpc(urls.channel), 'no-channel': rpc(urls.noChannel) } });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}
const stop = server => new Promise(resolve => server.close(resolve));

function browser() {
  let cookie = '';
  return async (path, { method = 'GET', json, token } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method,
      headers: { ...(json && { 'content-type': 'application/json' }), ...(cookie && { cookie }),
        ...(token && { authorization: `Bearer ${token}` }) },
      body: json && JSON.stringify(json) });
    const set = /fiber_buyer=[0-9a-f]{64}/.exec(response.headers.get('set-cookie') || '');
    if (set) cookie = set[0];
    const text = await response.text();
    return { status: response.status, body: text.startsWith('{') ? JSON.parse(text) : text };
  };
}

const chain = await result(urls.ckb, 'get_blockchain_info');
assert.equal(chain.chain, 'ckb_dev', 'refusing any chain except the local devnet');
const versions = {};
for (const name of ['seller', 'channel', 'noChannel']) {
  const info = await result(urls[name], 'node_info');
  versions[name] = `${info.version} (${info.commit_hash})`;
}
const before = await readyChannel(urls.seller);
const payerBefore = await readyChannel(urls.channel);
assert.equal(before.id, payerBefore.id, 'seller and paying wallet share the ready channel');
const stranded = await result(urls.noChannel, 'list_channels', [{}]);
assert.equal(stranded.channels.length, 0, 'the no-channel wallet must have no channel');
step('devnet ready', { chain: chain.chain, versions, channelId: before.id,
  sellerLocalShannons: before.local.toString(), payerLocalShannons: payerBefore.local.toString() });

const dir = await mkdtemp(join(tmpdir(), 'pocket-folio-e2e-'));
const dbPath = join(dir, 'store.sqlite');
let server = await start(dbPath);
let port = server.address().port;
try {
  const alice = browser();
  assert.deepEqual((await alice('/api/session')).body.owned, []);
  assert.equal((await alice('/api/stories/signal')).status, 403);

  // 1. Pending never unlocks.
  const first = (await alice('/api/orders', { method: 'POST', json: { storyId: 'signal' } })).body;
  assert.equal(first.status, 'pending');
  assert.equal(first.amountShannons, CKB.toString());
  assert.equal((await alice(`/api/orders/${first.id}`)).body.status, 'pending');
  assert.equal((await alice('/api/stories/signal')).status, 403);
  assert.equal(await sellerBalance(), before.local);
  step('pending order stays locked', { orderId: first.id, paymentHash: first.paymentHash, storyStatus: 403 });

  // 2. First purchase settles over the channel.
  const paid1 = (await alice(`/api/orders/${first.id}/pay`, { method: 'POST', json: { wallet: 'channel' } })).body;
  assert.equal(paid1.status, 'paid');
  const hash1 = { payment_hash: first.paymentHash };
  const payer1 = await result(urls.channel, 'get_payment', [hash1]);
  const invoice1 = await result(urls.seller, 'get_invoice', [hash1]);
  assert.equal(payer1.status, 'Success');
  assert.equal(invoice1.status, 'Paid');
  const story1 = await alice('/api/stories/signal');
  assert.equal(story1.status, 200);
  assert.equal(story1.body.title, 'The Last Relay');
  const after1 = await sellerBalance();
  assert.equal(after1 - before.local, CKB);
  step('first purchase settled and unlocked', { orderId: first.id, storyId: 'signal', paymentHash: first.paymentHash,
    payerStatus: payer1.status, sellerInvoiceStatus: invoice1.status, feeShannons: BigInt(payer1.fee).toString(),
    sellerChannelDeltaShannons: (after1 - before.local).toString(), storyStatus: 200 });

  // 3. Paying or ordering again never charges or grants twice.
  const again = (await alice(`/api/orders/${first.id}/pay`, { method: 'POST', json: { wallet: 'channel' } })).body;
  const reorder = (await alice('/api/orders', { method: 'POST', json: { storyId: 'signal' } })).body;
  assert.equal(again.status, 'paid');
  assert.equal(reorder.id, first.id);
  assert.equal(reorder.paymentHash, first.paymentHash);
  assert.equal(await sellerBalance(), after1);
  let ledger = (await alice('/api/seller/ledger', { token: sellerToken })).body;
  assert.equal(ledger.entitlements.filter(e => e.storyId === 'signal').length, 1);
  step('repeat pay and repeat order grant nothing new', { sameOrderId: reorder.id === first.id,
    sellerChannelDeltaShannons: '0', signalEntitlements: 1 });

  // 4. A wallet with funds but no channel fails for real and unlocks nothing.
  const doomed = (await alice('/api/orders', { method: 'POST', json: { storyId: 'tide' } })).body;
  const failed = (await alice(`/api/orders/${doomed.id}/pay`, { method: 'POST', json: { wallet: 'no-channel' } })).body;
  assert.equal(failed.status, 'failed');
  const hash2 = { payment_hash: doomed.paymentHash };
  const payer2 = await result(urls.noChannel, 'get_payment', [hash2]);
  const invoice2 = await result(urls.seller, 'get_invoice', [hash2]);
  assert.equal(payer2.status, 'Failed');
  assert.equal(invoice2.status, 'Cancelled');
  assert.equal((await alice('/api/stories/tide')).status, 403);
  assert.equal(await sellerBalance(), after1);
  step('failed payment stays locked', { orderId: doomed.id, storyId: 'tide', paymentHash: doomed.paymentHash,
    payerStatus: payer2.status, payerError: payer2.failed_error, sellerInvoiceStatus: invoice2.status,
    storeReason: failed.reason, sellerChannelDeltaShannons: '0', storyStatus: 403 });

  // 5. The failed order's invoice cannot be paid later, even by the wallet that has a channel.
  await node(urls.channel, 'send_payment', [{ invoice: doomed.invoice }]);
  const late = await until(() => node(urls.channel, 'get_payment', [hash2]), r => r.result?.status === 'Failed' || r.error);
  assert.notEqual(late.result?.status, 'Success');
  assert.equal((await alice(`/api/orders/${doomed.id}`)).body.status, 'failed');
  assert.equal((await alice('/api/stories/tide')).status, 403);
  assert.equal(await sellerBalance(), after1);
  step('cancelled invoice cannot be paid later', { orderId: doomed.id,
    payerStatus: late.result?.status ?? 'rejected', payerError: late.result?.failed_error ?? late.error?.message,
    sellerChannelDeltaShannons: '0' });

  // 6. Second purchase is a new order on the same channel.
  const second = (await alice('/api/orders', { method: 'POST', json: { storyId: 'tide' } })).body;
  assert.notEqual(second.id, doomed.id);
  assert.notEqual(second.paymentHash, doomed.paymentHash);
  const paid2 = (await alice(`/api/orders/${second.id}/pay`, { method: 'POST', json: { wallet: 'channel' } })).body;
  assert.equal(paid2.status, 'paid');
  const hash3 = { payment_hash: second.paymentHash };
  const payer3 = await result(urls.channel, 'get_payment', [hash3]);
  const invoice3 = await result(urls.seller, 'get_invoice', [hash3]);
  assert.equal(payer3.status, 'Success');
  assert.equal(invoice3.status, 'Paid');
  const story2 = await alice('/api/stories/tide');
  assert.equal(story2.status, 200);
  assert.equal(story2.body.title, 'Tide Index');
  const channelNow = await readyChannel(urls.seller);
  assert.equal(channelNow.id, before.id);
  assert.equal(channelNow.local - after1, 2n * CKB);
  step('second purchase settled on the same channel', { orderId: second.id, storyId: 'tide',
    paymentHash: second.paymentHash, payerStatus: payer3.status, sellerInvoiceStatus: invoice3.status,
    feeShannons: BigInt(payer3.fee).toString(), sellerChannelDeltaShannons: (channelNow.local - after1).toString(),
    sameChannel: channelNow.id === before.id, storyStatus: 200 });

  // 7. Restore after a store restart; a different browser owns nothing.
  await stop(server);
  server = await start(dbPath);
  port = server.address().port;
  const restored = (await alice('/api/session')).body;
  assert.deepEqual(restored.owned.sort(), ['signal', 'tide']);
  assert.equal((await alice('/api/stories/signal')).status, 200);
  assert.equal((await alice('/api/stories/tide')).status, 200);
  const stranger = browser();
  assert.deepEqual((await stranger('/api/session')).body.owned, []);
  assert.equal((await stranger('/api/stories/signal')).status, 403);
  assert.equal(await sellerBalance(), channelNow.local);
  step('restore after restart without a new grant or payment', { restoredStories: restored.owned,
    otherBrowserStoryStatus: 403, sellerChannelDeltaShannons: '0' });

  // 8. An invoice paid from outside the page unlocks on the next check.
  const outside = (await stranger('/api/orders', { method: 'POST', json: { storyId: 'signal' } })).body;
  assert.equal(outside.status, 'pending');
  await result(urls.channel, 'send_payment', [{ invoice: outside.invoice }]);
  const hash4 = { payment_hash: outside.paymentHash };
  const invoice4 = await until(() => result(urls.seller, 'get_invoice', [hash4]), r => r.status === 'Paid');
  assert.equal(invoice4.status, 'Paid');
  const checked = (await stranger(`/api/orders/${outside.id}`)).body;
  assert.equal(checked.status, 'paid');
  assert.equal(checked.wallet, null);
  assert.equal((await stranger('/api/stories/signal')).status, 200);
  const end = await readyChannel(urls.seller);
  assert.equal(end.local - channelNow.local, CKB);
  step('invoice paid outside the page unlocks on check', { orderId: outside.id, storyId: 'signal',
    paymentHash: outside.paymentHash, sellerInvoiceStatus: invoice4.status,
    sellerChannelDeltaShannons: (end.local - channelNow.local).toString(), storyStatus: 200 });

  // 9. The seller ledger matches what the seller node actually received.
  assert.equal((await stranger('/api/seller/ledger')).status, 401);
  assert.equal((await stranger('/api/seller/ledger', { token: 'x'.repeat(48) })).status, 401);
  ledger = (await stranger('/api/seller/ledger', { token: sellerToken })).body;
  const count = status => ledger.orders.filter(o => o.status === status).length;
  assert.equal(count('paid'), 3);
  assert.equal(count('failed'), 1);
  assert.equal(ledger.entitlements.length, 3);
  assert.equal(new Set(ledger.entitlements.map(e => e.orderId)).size, 3);
  assert.equal(BigInt(ledger.summary.receivedShannons), end.local - before.local);
  step('seller ledger matches the seller node', { paidOrders: count('paid'), failedOrders: count('failed'),
    entitlements: ledger.entitlements.length, ledgerReceivedShannons: ledger.summary.receivedShannons,
    sellerChannelDeltaShannons: (end.local - before.local).toString(), withoutTokenStatus: 401 });
} finally {
  await stop(server).catch(() => null);
  await rm(dir, { recursive: true, force: true });
}

const out = env.EVIDENCE_FILE || join(root, 'evidence', 'store-e2e.json');
await mkdir(dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify({ recordedAt: new Date().toISOString(), network: 'ckb_dev (local devnet, test CKB only)',
  realFiberPayments: true, steps }, null, 2)}\n`);
console.log(`\n${steps.length} steps passed. Evidence: ${out}`);
