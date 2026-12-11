// Optional: records the demo video. Not needed to run or test the store.
// Needs an X display, ffmpeg, xterm, Chromium and playwright-core (set PLAYWRIGHT_CORE to its index.mjs
// if it is not installed here). The store and the local devnet must already be running with a fresh
// store database. Every payment in the recording is a real Fiber payment between local devnet nodes;
// the clicks are scripted and the caption pane says so.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const env = process.env;
const display = env.DISPLAY;
if (!display) throw new Error('Set DISPLAY to a 1920x1080 X display.');
const out = env.OUT || join(root, 'pocket-folio-demo.mp4');
const base = env.STORE_URL || 'http://127.0.0.1:8787';
const token = env.SELLER_TOKEN || /^SELLER_TOKEN=(\S+)/m.exec(readFileSync(join(root, '.env.local'), 'utf8'))?.[1];
if (!token) throw new Error('SELLER_TOKEN is not set.');
const { chromium } = await import(env.PLAYWRIGHT_CORE || 'playwright-core');

const captions = join(mkdtempSync(join(tmpdir(), 'pocket-folio-rec-')), 'captions.txt');
writeFileSync(captions, '');
let step = 0;
const say = async (text, pause = 3500) => {
  step += 1;
  appendFileSync(captions, `\n ${String(step).padStart(2, ' ')}. ${text}\n`);
  await sleep(pause);
};
const term = (geometry, size, command) => spawn('xterm', ['-geometry', geometry, '-fa', 'DejaVu Sans Mono', '-fs', size,
  '-bg', '#12201b', '-fg', '#e8eadf', '-b', '14', '+sb', '-e', 'sh', '-c', command], { stdio: 'ignore' });
const kids = [
  term('66x17+1196+0', '13', `python3 '${join(root, 'rail', 'monitor.py')}'`),
  term('56x24+1196+452', '15', `printf '\\033[?25l\\n  WHAT YOU ARE WATCHING\\n'; tail -f '${captions}' | fold -s -w 54`),
];
await sleep(1500);
const ffmpeg = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'x11grab', '-framerate', '25', '-video_size', '1920x1080',
  '-i', display, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out],
  { stdio: ['pipe', 'inherit', 'inherit'] });
const profile = mkdtempSync(join(tmpdir(), 'pocket-folio-profile-'));
mkdirSync(join(profile, 'Default'));
writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ credentials_enable_service: false,
  profile: { password_manager_enabled: false } }));
const context = await chromium.launchPersistentContext(profile, {
  headless: false, executablePath: env.CHROMIUM || undefined, viewport: null,
  args: ['--window-position=0,0', '--window-size=1180,1080', `--app=${base}`, '--no-first-run', '--test-type'] });
try {
  const page = context.pages()[0] || await context.newPage();
  if (!page.url().startsWith(base)) await page.goto(base);
  await page.waitForSelector('article.book');
  const card = title => page.locator('article.book', { hasText: title });
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const paid = () => page.waitForSelector('#panel .badge:text("Paid")', { timeout: 30000 });

  await say('Screen recording of the real store on a local CKB devnet. Every payment is a real Fiber payment between local nodes. Test CKB only. Nothing is simulated. Clicks are scripted.', 7000);
  await say('The pane above reads balances straight from the Fiber nodes.', 4000);

  await say('A reader previews The Last Relay for free.', 1500);
  await card('The Last Relay').scrollIntoViewIfNeeded();
  await card('The Last Relay').getByRole('button', { name: 'Preview' }).click();
  await sleep(4500);
  await say('Buy: the seller node issues a real invoice for 1 test CKB. Pending, so the story stays locked.', 500);
  await click('Buy for 1 test CKB');
  await page.waitForSelector('text=Pending, not unlocked');
  await sleep(6000);
  await say('Pay from the demo wallet, a local Fiber node with a funded channel to the seller.', 1500);
  await click('Pay from the demo wallet');
  await paid();
  await say('Both nodes agree: invoice Paid, wallet Success. The seller node balance rose by 1.', 6000);
  await click('Open the story');
  await say('The paid story opens and the reader picks a path to an ending.', 5000);
  await page.locator('#panel button.choice').first().click();
  await sleep(5000);
  await page.locator('#panel button.choice').last().click();
  await sleep(6000);
  await page.locator('#close').click();

  await say('Second title, Tide Index, 2 test CKB. First a wallet that has funds on chain but no channel.', 1500);
  await card('Tide Index').getByRole('button', { name: 'Preview' }).click();
  await sleep(3500);
  await click('Buy for 2 test CKB');
  await page.waitForSelector('text=Pending, not unlocked');
  await sleep(3500);
  await click('Try the wallet with no channel');
  await page.waitForSelector('text=Failed, not unlocked', { timeout: 30000 });
  await say('Fiber could not route it. Failed, not unlocked. The invoice is cancelled and the seller balance did not move.', 7500);
  await say('A new order, paid from the wallet with the channel. Same channel as the first purchase.', 1500);
  await click('Start another order');
  await page.waitForSelector('text=Pending, not unlocked');
  await sleep(3000);
  await click('Pay from the demo wallet');
  await paid();
  await say('Paid. The seller node balance rose by 2. No new channel was opened.', 6000);
  await click('Open the story');
  await sleep(4500);
  await page.locator('#panel button.choice').last().click();
  await sleep(4500);
  await page.locator('#panel button.choice').first().click();
  await sleep(6000);
  await page.locator('#close').click();

  await say('Reload the page. Both stories are still unlocked for this browser.', 1000);
  await page.reload({ waitUntil: 'networkidle' });
  await card('Tide Index').scrollIntoViewIfNeeded();
  await sleep(4000);
  await click('Restore purchases');
  await say('Restore re-reads the purchases. Nothing is charged and the node balances do not move.', 5000);
  await card('The Last Relay').getByRole('button', { name: 'Read' }).click();
  await say('An owned story opens directly. It cannot be bought twice.', 4500);
  await page.locator('#close').click();

  await say('Seller desk. The seller token is typed into a masked field.', 1000);
  await click('Seller desk');
  await page.getByLabel('Seller token').fill(token);
  await sleep(1500);
  await click('Open ledger');
  await page.waitForSelector('text=Entitlements');
  await page.locator('#seller .total').scrollIntoViewIfNeeded();
  await say('Two receipts, 3 test CKB, matching the seller node. The failed attempt is listed apart and granted nothing.', 7000);
  await page.locator('#seller section').last().scrollIntoViewIfNeeded();
  await say('Each grant points at the one order that paid for it.', 6000);
  await say('End. What this does not show: funding a wallet, opening a channel, or any real customer.', 7000);
} finally {
  await context.close().catch(() => null);
  ffmpeg.stdin.write('q');
  await new Promise(resolve => ffmpeg.on('close', resolve));
  for (const kid of kids) kid.kill('SIGTERM');
}
console.log(`Recording written to ${out}`);
