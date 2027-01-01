import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { buildTheoryList, writeTheoryList, READ_CHUNK } from './theory-list.mjs';

const corpus = { mean: [0, 0, 0] };
const axes = { exp_theory: { w: [1, 0, 0], b: 0 } };
const topics = {
  leaves: [
    { id: 'x', label: 'X', centroid: [1, 0, 0] },
    { id: 'y', label: 'Y', centroid: [0, 1, 0] },
  ],
};
const pack = { corpus, axes, topics };

test('hand-made vector score equals corpusSpace plus axisProbability', () => {
  const list = buildTheoryList(
    [{ id: '2601.1', title: 'One', categories: ['quant-ph'], sha: 'a' }],
    { a: [1, 0, 0] },
    pack,
    { date: '2026-12-28' },
  );
  assert.equal(list.papers[0].p_theory, Number((1 / (1 + Math.exp(-1))).toFixed(3)));
  assert.equal(list.papers[0].topic, 'X');
});

test('sort order, quant-ph filter, and missing vectors', () => {
  const stones = [
    { id: 'b', categories: ['quant-ph'], sha: 'b' },
    { id: 'a', categories: ['quant-ph'], sha: 'a' },
    { id: 'x', categories: ['cs.AI'], sha: 'x' },
    { id: 'missing', categories: ['quant-ph'] },
  ];
  const list = buildTheoryList(stones, {
    b: [1, 0, 0],
    a: [1, 0, 0],
  }, pack, { date: '2026-12-28' });
  assert.deepEqual(list.papers.map((p) => p.id), ['a', 'b']);
  assert.equal(list.count, 2);
  assert.equal(list.missing, 1);
});

test('non-finite score is missing', () => {
  const list = buildTheoryList(
    [{ id: 'bad', categories: ['quant-ph'], sha: 'bad' }],
    { bad: [NaN, 0, 0] },
    pack,
    { date: '2026-12-28' },
  );
  assert.equal(list.count, 0);
  assert.equal(list.missing, 1);
});

function base64Vector(value = 0) {
  const f = new Float32Array(768);
  f[0] = value;
  f[1] = 1 - value;
  return Buffer.from(f.buffer).toString('base64');
}

test('fetch failure never throws and writes nothing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'theory-fetch-'));
  const result = await writeTheoryList(
    [{ arxivId: '2601.1', title: 'One', abstract: 'Abstract', categories: ['quant-ph'] }],
    { dir, endpoint: 'https://cache.test', fetchImpl: async () => { throw new Error('offline'); }, now: new Date('2026-12-28T09:00Z') },
  );
  assert.equal(result, null);
  await assert.rejects(() => fs.stat(path.join(dir, 'latest.json')), { code: 'ENOENT' });
});

test('HTTP 500 never throws and writes nothing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'theory-500-'));
  const result = await writeTheoryList(
    [{ arxivId: '2601.1', title: 'One', abstract: 'Abstract', categories: ['quant-ph'] }],
    { dir, endpoint: 'https://cache.test', fetchImpl: async () => ({ ok: false, status: 500 }), now: new Date('2026-12-28T09:00Z') },
  );
  assert.equal(result, null);
  await assert.rejects(() => fs.stat(path.join(dir, 'latest.json')), { code: 'ENOENT' });
});

test('cache reads are chunked by READ_CHUNK', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'theory-chunk-'));
  const requests = [];
  const stones = Array.from({ length: READ_CHUNK + 1 }, (_, i) => ({
    arxivId: `2601.${i}`,
    title: `Paper ${i}`,
    abstract: `Abstract ${i}`,
    categories: ['quant-ph'],
  }));
  await writeTheoryList(stones, {
    dir,
    endpoint: 'https://cache.test',
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      requests.push(body.sha.length);
      return { ok: true, status: 200, json: async () => ({ hits: {} }) };
    },
    now: new Date('2026-12-28T09:00Z'),
  });
  assert.deepEqual(requests, [READ_CHUNK, 1]);
});

test('writes dated and latest files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'theory-write-'));
  const result = await writeTheoryList([
    { arxivId: '2601.2', title: 'Two', abstract: 'Abstract two', categories: ['quant-ph'] },
    { arxivId: '2601.1', title: 'One', abstract: 'Abstract one', categories: ['quant-ph'] },
  ], {
    dir,
    endpoint: 'https://cache.test',
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const hits = {};
      for (const sha of body.sha) hits[sha] = base64Vector(1);
      return { ok: true, status: 200, json: async () => ({ hits }) };
    },
    now: new Date('2026-12-28T09:00Z'),
  });
  assert.ok(result);
  assert.equal(result.count, 2);
  const dated = JSON.parse(await fs.readFile(path.join(dir, '2026-12-28.json'), 'utf8'));
  const latest = JSON.parse(await fs.readFile(path.join(dir, 'latest.json'), 'utf8'));
  assert.deepEqual(dated, latest);
});
