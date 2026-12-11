import { createServer } from 'node:http';
import { readFile, realpath, mkdir, chmod } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { rpc } from './fiber.mjs';
import { prices, problem, publicOrder, store } from './store.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
  '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const hash = s => createHash('sha256').update(s).digest();

async function body(req) {
  if ((req.headers['content-type'] || '').split(';')[0].trim() !== 'application/json')
    throw problem(415, 'Send application/json.');
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > 4096) throw problem(413, 'Body too large.');
    parts.push(part);
  }
  try {
    const data = JSON.parse(Buffer.concat(parts).toString());
    if (typeof data !== 'object' || !data || Array.isArray(data)) throw new Error();
    return data;
  } catch { throw problem(400, 'Expected a JSON object.'); }
}

export function service({ dbPath, seller, wallets = {}, sellerToken, base = root, settle }) {
  if (sellerToken && sellerToken.length < 24) throw new Error('SELLER_TOKEN must be at least 24 characters.');
  const demoWallets = Object.keys(wallets);
  const db = store(dbPath, seller, wallets, settle);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    const json = (value, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    try {
      const host = req.headers.host;
      const port = server.address().port;
      const peer = req.socket.remoteAddress;
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) ||
        !['127.0.0.1', 'localhost'].some(h => host === `${h}:${port}` || (port === 80 && host === h)) ||
        Object.keys(req.headers).some(h => /^(forwarded$|x-forwarded-|x-real-ip$|via$)/.test(h)) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        req.headers['sec-fetch-site'] === 'cross-site') throw problem(403, 'Local same-origin access only.');
      const path = new URL(req.url, `http://${host}`).pathname;
      if (!path.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') throw problem(405, 'Method not allowed.');
        const rel = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1));
        if (rel.split('/').some(p => !p || p.startsWith('.') || !/^[\w.@-]+$/.test(p))) throw problem(404, 'Not found.');
        const dir = join(base, 'public');
        const file = await realpath(join(dir, rel)).catch(() => '');
        if (!file.startsWith(dir + sep) || !mime[extname(file)]) throw problem(404, 'Not found.');
        const data = await readFile(file);
        res.writeHead(200, { 'Content-Type': mime[extname(file)] });
        return res.end(req.method === 'HEAD' ? undefined : data);
      }
      if (path === '/api/seller/ledger' && req.method === 'GET') {
        if (!sellerToken || !timingSafeEqual(hash(req.headers.authorization || ''), hash(`Bearer ${sellerToken}`)))
          throw problem(401, 'Seller authorization required.');
        return json(db.ledger());
      }
      const cookie = /(?:^|;\s*)fiber_buyer=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
      const { token, buyer } = db.session(cookie);
      if (token) res.setHeader('Set-Cookie', `fiber_buyer=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`);
      if (path === '/api/session' && req.method === 'GET') {
        const orders = (await db.refresh(buyer)).map(publicOrder);
        return json({ owned: db.owned(buyer), orders, demoPayer: demoWallets.length > 0, demoWallets });
      }
      if (path === '/api/orders' && req.method === 'POST') {
        const input = await body(req);
        if (Object.keys(input).some(k => k !== 'storyId')) throw problem(400, 'Only storyId is accepted.');
        return json(publicOrder(await db.order(buyer, input.storyId)));
      }
      const order = /^\/api\/orders\/([a-f0-9-]{36})(\/pay)?$/.exec(path);
      if (order) {
        db.find(buyer, order[1]);
        if (!order[2] && req.method === 'GET') return json(publicOrder(await db.poll(order[1])));
        if (order[2] && req.method === 'POST') {
          if (!demoWallets.length) throw problem(403, 'Local demo wallets are disabled.');
          const input = await body(req);
          if (Object.keys(input).some(k => k !== 'wallet')) throw problem(400, 'Only wallet is accepted.');
          return json(publicOrder(await db.pay(order[1], input.wallet ?? demoWallets[0])));
        }
      }
      const story = /^\/api\/stories\/([a-z]+)$/.exec(path)?.[1];
      if (story && prices.has(story) && req.method === 'GET') {
        if (!db.owned(buyer).includes(story)) throw problem(403, 'Purchase required.');
        const raw = await readFile(join(base, 'content', `${story}.json`));
        JSON.parse(raw);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(raw);
      }
      throw problem(404, 'Not found.');
    } catch (error) {
      if (Number.isInteger(error.code)) return json({ error: error.message }, error.code);
      return json({ error: 'Store or Fiber node unavailable.' }, 503);
    }
  });
  server.on('close', () => db.close());
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const env = process.env;
  const dbPath = resolve(env.STORE_DB || join(root, '.local', 'store.sqlite'));
  await mkdir(dirname(dbPath), { recursive: true, mode: 0o700 });
  const wallets = {};
  if (env.DEMO_PAYER === '1') {
    wallets.channel = rpc(env.PAYER_RPC_URL || 'http://127.0.0.1:21714', env.PAYER_RPC_TOKEN);
    if (env.PAYER_NO_CHANNEL_RPC_URL) wallets['no-channel'] = rpc(env.PAYER_NO_CHANNEL_RPC_URL, env.PAYER_NO_CHANNEL_RPC_TOKEN);
  }
  const server = service({ dbPath, seller: rpc(env.SELLER_RPC_URL || 'http://127.0.0.1:21715', env.SELLER_RPC_TOKEN),
    wallets, sellerToken: env.SELLER_TOKEN });
  await chmod(dbPath, 0o600);
  server.listen(Number(env.PORT || 8787), '127.0.0.1', () => {
    console.log(`Local Fiber devnet store: http://127.0.0.1:${server.address().port}`);
  });
}
