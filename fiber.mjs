import { randomUUID } from 'node:crypto';

const local = new Set(['127.0.0.1', '[::1]']);
const methods = new Set(['new_invoice', 'get_invoice', 'cancel_invoice', 'send_payment', 'get_payment']);

export function parseHexAmount(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

export function rpc(endpoint, token) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || !local.has(url.hostname) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/') {
    throw new Error('Fiber RPC must be a numeric loopback HTTP origin');
  }
  return async (method, params) => {
    if (!methods.has(method)) throw new Error('Fiber RPC method is not used by the store');
    const id = randomUUID();
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: [params] }),
    });
    if (!response.ok) throw new Error('Fiber RPC unavailable');
    const reply = await response.json();
    if (reply.jsonrpc !== '2.0' || reply.id !== id) throw new Error('Invalid Fiber RPC reply');
    if (reply.error) {
      const problem = new Error('Fiber RPC rejected the request');
      problem.rejected = true;
      problem.detail = typeof reply.error.message === 'string' ? reply.error.message : '';
      throw problem;
    }
    if (!reply.result || typeof reply.result !== 'object') throw new Error('Missing Fiber result');
    return reply.result;
  };
}

export function invoiceMatches(result, amount, hash, encoded) {
  const invoice = result?.invoice;
  const parsed = parseHexAmount(invoice?.amount);
  let expected = null;
  try { expected = BigInt(amount); } catch { return false; }
  const paymentHash = invoice?.data?.payment_hash;
  const address = result?.invoice_address;
  if (parsed === null || parsed !== expected || invoice.currency !== 'Fibd') return false;
  if (!Array.isArray(invoice.data?.attrs)) return false;
  if (invoice.data.attrs.some(attr => attr && typeof attr === 'object' && Object.hasOwn(attr, 'udt_script'))) return false;
  if (typeof paymentHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(paymentHash)) return false;
  if (hash && paymentHash.toLowerCase() !== String(hash).toLowerCase()) return false;
  if (typeof address !== 'string' || !address.startsWith('fibd')) return false;
  const separator = address.lastIndexOf('1');
  if (address.slice(0, separator) !== `fibd${expected}` ||
      !/^[qpzry9x8gf2tvdw0s3jn54khce6mua7l]+$/.test(address.slice(separator + 1))) return false;
  if (encoded && address !== encoded) return false;
  return true;
}

export function failureReason(detail) {
  const text = String(detail || '');
  if (/insufficient|liquidity|not enough/i.test(text))
    return 'The paying wallet has no channel capacity that reaches the seller.';
  if (/route|path/i.test(text)) return 'Fiber found no route from the paying wallet to the seller.';
  if (/cancel/i.test(text)) return 'The invoice was cancelled before it was paid.';
  if (/expir/i.test(text)) return 'The invoice expired before it was paid.';
  return 'The paying wallet reported the payment as failed.';
}
