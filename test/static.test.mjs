// Checks the public-safe static sample: no paid story text, no API calls, labels present.
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';

const app = dirname(dirname(fileURLToPath(import.meta.url)));

async function paidSentences() {
  const out = [];
  for (const id of ['signal', 'tide']) {
    const story = JSON.parse(await readFile(join(app, 'content', `${id}.json`), 'utf8'));
    assert.ok(story.nodes[story.start], `${id} has a start page`);
    const endings = Object.values(story.nodes).filter(node => node.choices.length === 0);
    assert.ok(endings.length >= 2, `${id} has at least two endings`);
    for (const node of Object.values(story.nodes)) {
      for (const choice of node.choices) assert.ok(story.nodes[choice.to], `${id}: choice leads to a real page`);
      out.push(...node.text.split(/(?<=[.?!”])\s+/).filter(sentence => sentence.length > 30));
    }
  }
  return out;
}

async function filesUnder(dir) {
  const names = await readdir(dir);
  return Promise.all(names.map(async name => [name, await readFile(join(dir, name), 'utf8')]));
}

test('paid story text is in neither the public folder nor the static sample', async () => {
  const dist = await mkdtemp(join(tmpdir(), 'pocket-folio-dist-'));
  try {
    execFileSync(process.execPath, [join(app, 'scripts', 'static.mjs'), dist], { env: { PATH: process.env.PATH } });
    const sentences = await paidSentences();
    assert.ok(sentences.length > 20);
    for (const dir of [join(app, 'public'), dist]) {
      for (const [name, text] of await filesUnder(dir)) {
        for (const sentence of sentences) assert.equal(text.includes(sentence), false, `${name} leaks: ${sentence}`);
      }
    }
    const names = (await readdir(dist)).sort();
    assert.deepEqual(names, ['_headers', 'app.js', 'index.html', 'mark.svg', 'recorded.js', 'sample.js', 'signal.svg', 'style.css', 'tide.svg']);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('the static sample is labeled, cannot reach an API and carries no secrets', async () => {
  const dist = await mkdtemp(join(tmpdir(), 'pocket-folio-dist-'));
  try {
    execFileSync(process.execPath, [join(app, 'scripts', 'static.mjs'), dist], { env: { PATH: process.env.PATH } });
    const page = await readFile(join(dist, 'index.html'), 'utf8');
    assert.match(page, /Static sample\. Nothing on this page is a live payment\./);
    assert.match(page, /<script src="sample\.js"><\/script>/);
    assert.doesNotMatch(page, /config\.js/);
    assert.match(await readFile(join(dist, 'sample.js'), 'utf8'), /POCKET_FOLIO_MODE = "sample"/);
    const headers = await readFile(join(dist, '_headers'), 'utf8');
    assert.match(headers, /default-src 'none'/);
    assert.doesNotMatch(headers, /connect-src/);
    const script = await readFile(join(dist, 'app.js'), 'utf8');
    assert.match(script, /SIMULATED · NO PAYMENT/);
    assert.match(script, /RECORDED ON A LOCAL DEVNET · NOT LIVE/);
    const recorded = await readFile(join(dist, 'recorded.js'), 'utf8');
    assert.doesNotMatch(recorded, /fibd1|invoice_address|cookie|token|preimage|orderId/i);
    assert.match(recorded, /"payerStatus": "Success"/);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});
