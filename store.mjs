import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { failureReason, invoiceMatches } from './fiber.mjs';

export const prices = new Map([['signal', '100000000'], ['tide', '200000000']]);
const digest = value => createHash('sha256').update(value).digest('hex');
export const publicOrder = ({ buyer, ...order }) => order;
export const problem = (code, message) => Object.assign(new Error(message), { code });

export function store(path, seller, wallets = {}, { settleWaitMs = 500, settleTries = 16 } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS buyers (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY NOT NULL, buyer TEXT NOT NULL REFERENCES buyers(id), storyId TEXT NOT NULL,
      amountShannons TEXT NOT NULL, invoice TEXT NOT NULL, paymentHash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL, reason TEXT, createdAt TEXT NOT NULL,
      wallet TEXT, invoiceStatus TEXT, walletStatus TEXT, settledAt TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS active_order ON orders(buyer,storyId)
      WHERE status NOT IN ('failed','expired');
    CREATE TABLE IF NOT EXISTS entitlements (
      buyer TEXT NOT NULL REFERENCES buyers(id), storyId TEXT NOT NULL,
      orderId TEXT NOT NULL UNIQUE REFERENCES orders(id), grantedAt TEXT NOT NULL,
      PRIMARY KEY(buyer,storyId));
  `);
  const q = sql => db.prepare(sql);
  const inflight = new Map();
  const once = (key, work) => {
    if (!inflight.has(key)) inflight.set(key, Promise.resolve().then(work).finally(() => inflight.delete(key)));
    return inflight.get(key);
  };
  const byId = id => q('SELECT * FROM orders WHERE id=?').get(id);
  const isOpen = o => o.status === 'pending' || o.status === 'processing';
  const active = (buyer, story) => q(`SELECT * FROM orders WHERE buyer=? AND storyId=?
    AND status NOT IN ('failed','expired')`).get(buyer, story);
  const close = (o, status, reason) => q(`UPDATE orders SET status=?, reason=? WHERE id=?
    AND status IN ('pending','processing')`).run(status, reason, o.id);
  const observe = (o, invoiceStatus, walletStatus) => q(`UPDATE orders SET invoiceStatus=?, walletStatus=?
    WHERE id=?`).run(invoiceStatus, walletStatus, o.id);

  function grant(o) {
    const now = new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try {
      const paid = q(`UPDATE orders SET status='paid', reason=NULL, settledAt=? WHERE id=?
        AND status IN ('pending','processing')`).run(now, o.id);
      if (paid.changes) q('INSERT INTO entitlements VALUES(?,?,?,?)').run(o.buyer, o.storyId, o.id, now);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  async function look(o) {
    const args = { payment_hash: o.paymentHash };
    const invoice = await seller('get_invoice', args).catch(() => null);
    if (!invoiceMatches(invoice, o.amountShannons, o.paymentHash, o.invoice)) return null;
    const payment = o.wallet && wallets[o.wallet]
      ? await wallets[o.wallet]('get_payment', args).catch(() => null) : null;
    const mine = typeof payment?.payment_hash === 'string' && payment.payment_hash.toLowerCase() === o.paymentHash;
    return { invoiceStatus: invoice.status, walletStatus: mine ? payment.status : null,
      failedError: mine ? payment.failed_error : null };
  }

  async function failAttempt(o, detail) {
    const args = { payment_hash: o.paymentHash };
    await seller('cancel_invoice', args).catch(() => null);
    const seen = await look(o);
    if (!seen) return;
    observe(o, seen.invoiceStatus, seen.walletStatus);
    if (seen.invoiceStatus === 'Cancelled') close(o, 'failed', failureReason(detail));
    else if (seen.invoiceStatus === 'Paid') grant(o);
  }

  async function reconcile(id) {
    const o = byId(id);
    if (!isOpen(o)) return o;
    const seen = await look(o);
    if (!seen) return byId(id);
    observe(o, seen.invoiceStatus, seen.walletStatus);
    if (seen.invoiceStatus === 'Paid') {
      const settled = !o.wallet || seen.walletStatus === 'Success' || seen.walletStatus === 'Failed';
      if (settled) grant(o);
    } else if (seen.invoiceStatus === 'Expired') close(o, 'expired', 'The invoice expired before it was paid.');
    else if (seen.invoiceStatus === 'Cancelled') close(o, 'failed', failureReason('cancelled'));
    else if (seen.walletStatus === 'Failed') await failAttempt(o, seen.failedError);
    return byId(id);
  }

  return {
    close: () => db.close(),
    session(cookie) {
      if (/^[0-9a-f]{64}$/.test(cookie || '') && q('SELECT id FROM buyers WHERE id=?').get(digest(cookie))) {
        return { buyer: digest(cookie) };
      }
      const token = randomBytes(32).toString('hex'), buyer = digest(token);
      q('INSERT INTO buyers VALUES(?)').run(buyer);
      return { buyer, token };
    },
    owned: buyer => q('SELECT storyId FROM entitlements WHERE buyer=? ORDER BY grantedAt').all(buyer).map(r => r.storyId),
    async refresh(buyer) {
      const open = q(`SELECT id FROM orders WHERE buyer=? AND status IN ('pending','processing')`).all(buyer);
      await Promise.all(open.map(o => once(`poll:${o.id}`, () => reconcile(o.id)).catch(() => null)));
      return q(`SELECT * FROM orders WHERE buyer=? AND status IN ('pending','processing')
        ORDER BY createdAt`).all(buyer);
    },
    order(buyer, story) {
      if (!prices.has(story)) throw problem(400, 'Unknown story.');
      return once(`new:${buyer}:${story}`, async () => {
        const current = active(buyer, story);
        if (current) return current;
        const amount = prices.get(story), id = randomUUID();
        const result = await seller('new_invoice', { amount: `0x${BigInt(amount).toString(16)}`,
          currency: 'Fibd', description: `${story}:${id}`, expiry: '0x384' });
        if (!invoiceMatches(result, amount)) throw problem(502, 'Seller returned an invalid devnet invoice.');
        const paymentHash = result.invoice.data.payment_hash.toLowerCase();
        try {
          q(`INSERT INTO orders (id,buyer,storyId,amountShannons,invoice,paymentHash,status,createdAt,invoiceStatus)
            VALUES(?,?,?,?,?,?,?,?,?)`).run(id, buyer, story, amount, result.invoice_address, paymentHash,
            'pending', new Date().toISOString(), 'Open');
        } catch (error) {
          if (String(error.message).includes('UNIQUE')) throw problem(409, 'Duplicate invoice rejected.');
          throw error;
        }
        return byId(id);
      });
    },
    find(buyer, id) {
      const o = byId(id);
      if (o?.buyer !== buyer) throw problem(404, 'Order not found.');
      return o;
    },
    poll: id => once(`poll:${id}`, () => reconcile(id)),
    pay: (id, wallet) => once(`pay:${id}`, async () => {
      if (!Object.hasOwn(wallets, wallet)) throw problem(400, 'Unknown demo wallet.');
      const o = byId(id);
      if (o.status !== 'pending') return reconcile(id);
      const claimed = q(`UPDATE orders SET status='processing', wallet=? WHERE id=? AND status='pending'`)
        .run(wallet, id);
      if (claimed.changes) {
        try { await wallets[wallet]('send_payment', { invoice: o.invoice }); }
        catch (error) {
          if (error.rejected) await failAttempt(byId(id), error.detail);
        }
      }
      let latest = await reconcile(id);
      for (let i = 0; i < settleTries && latest.status === 'processing'; i += 1) {
        await sleep(settleWaitMs);
        latest = await reconcile(id);
      }
      return latest;
    }),
    ledger() {
      const orders = q('SELECT * FROM orders ORDER BY createdAt DESC').all().map(publicOrder);
      const paid = orders.filter(o => o.status === 'paid');
      return {
        orders,
        entitlements: q('SELECT storyId,orderId,grantedAt FROM entitlements ORDER BY grantedAt DESC').all(),
        summary: { paidOrders: paid.length,
          receivedShannons: paid.reduce((sum, o) => sum + BigInt(o.amountShannons), 0n).toString() },
      };
    },
  };
}
