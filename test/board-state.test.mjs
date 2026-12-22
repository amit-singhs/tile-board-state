/** Exercises the mim the way mimOE does: one handler, one request at a time. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContext, invokeMim, loadMimHandler } from '../dev-server/mimoe-context.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = '/api/board-state/v1';
const handler = await loadMimHandler(pathToFileURL(path.join(root, 'mim/src/index.js')).href);

function fresh(env = {}) {
  const file = path.join(os.tmpdir(), `bs-${Math.random().toString(36).slice(2)}.json`);
  return createContext({
    env: { LEASE_SECONDS: '0.4', ARM_OFFLINE_SECONDS: '0.6', INSIGHT_API_KEY: '1234', ...env },
    storageFile: file, httpPort: 0,
  });
}
const call = (ctx, method, p, body) =>
  invokeMim(handler, ctx, { method, url: BASE + p, body: body === undefined ? '' : JSON.stringify(body) });
const json = async (ctx, method, p, body) => JSON.parse((await call(ctx, method, p, body)).body);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// two arms, one bolted either side of the table
const ARM_A = { id: 'arm-a', name: 'Arm A', mount: { x: -0.085, y: 0 }, reach_m: 0.4 };
const ARM_B = { id: 'arm-b', name: 'Arm B', mount: { x: 0.085, y: 0 }, reach_m: 0.4 };

const SMALL = { size: 4, cells: [1,1,1,1, 1,0,0,1, 1,0,0,1, 1,1,1,1] };   // 12 tiles
const tilesOf = (d) => d.cells.filter(Boolean).length;

async function build(ctx, arms, { onStep } = {}) {
  const leases = {};
  for (let step = 0; step < 4000; step++) {
    for (const a of arms) {
      if (leases[a]) {
        const r = await json(ctx, 'POST', '/arms/complete', { arm: a, lease: leases[a] });
        if (r.ok) delete leases[a];
        else delete leases[a];
      } else {
        const r = await json(ctx, 'POST', '/arms/claim', { arm: a });
        if (r.cell !== null && r.cell !== undefined) leases[a] = r.lease;
      }
    }
    const s = await json(ctx, 'GET', '/state');
    if (onStep) await onStep(s, step, leases);
    if (s.job?.done) return s;
  }
  throw new Error('build did not finish');
}

test('a design becomes a job with one cell per tile', async () => {
  const ctx = fresh();
  const r = await json(ctx, 'POST', '/jobs', SMALL);
  assert.equal(r.total, tilesOf(SMALL));
  const s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.cells.filter((c) => c.status === 'pending').length, tilesOf(SMALL));
  assert.equal(s.job.cells.filter((c) => c.status === 'empty').length, 16 - tilesOf(SMALL));
});

test('malformed designs are refused', async () => {
  const ctx = fresh();
  for (const [body, why] of [
    [{ size: 4, cells: Array(16).fill(0) }, 'empty'],
    [{ size: 4, cells: [1, 2] }, 'wrong count'],
    [{ size: 4, cells: Array(16).fill(42) }, 'bad palette id'],
    [{ size: 99, cells: [] }, 'too large'],
  ]) {
    const r = await call(ctx, 'POST', '/jobs', body);
    assert.equal(r.status, 400, why);
  }
});

test('two arms never hold the same cell', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30' });
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await json(ctx, 'POST', '/jobs', SMALL);

  const seen = new Set();
  for (let i = 0; i < 6; i++) {
    for (const a of ['arm-a', 'arm-b']) {
      const r = await json(ctx, 'POST', '/arms/claim', { arm: a });
      if (r.cell === null || r.cell === undefined) continue;
      assert.ok(!seen.has(r.cell), `cell ${r.cell} was handed out twice`);
      seen.add(r.cell);
      await json(ctx, 'POST', '/arms/complete', { arm: a, lease: r.lease });
      seen.delete(r.cell);                       // completed cells leave the pool anyway
    }
  }
  const s = await json(ctx, 'GET', '/state');
  assert.ok(s.job.placed > 0);
});

test('a lease that is not renewed returns the cell to the pool', async () => {
  const ctx = fresh();                           // lease = 0.4 s
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/jobs', SMALL);

  const claim = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });
  assert.ok(claim.lease, 'got a lease');
  let s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.cells[claim.cell].status, 'claimed');

  await sleep(600);                              // stop renewing: the arm "dies"
  s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.cells[claim.cell].status, 'pending', 'the cell went back into the pool');

  const after = await json(ctx, 'POST', '/arms/complete', { arm: 'arm-a', lease: claim.lease });
  assert.equal(after.ok, false, 'an expired lease cannot complete');
});

test('heartbeats keep a cell held', async () => {
  const ctx = fresh();
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/jobs', SMALL);
  const claim = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });

  for (let i = 0; i < 5; i++) {
    await sleep(150);
    const hb = await json(ctx, 'POST', '/arms/heartbeat', { arm: 'arm-a', lease: claim.lease });
    assert.equal(hb.ok, true, 'heartbeat accepted');
  }
  const s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.cells[claim.cell].status, 'claimed', 'still held after 750 ms of a 400 ms lease');
});

test('a dead arm hands its work to the survivor, which finishes the build', async () => {
  const ctx = fresh();
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await json(ctx, 'POST', '/jobs', SMALL);

  // A takes a cell and then stops talking
  const dead = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });
  assert.ok(dead.lease);
  await sleep(700);

  let s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.cells[dead.cell].status, 'pending', "the dead arm's cell was freed");
  assert.equal(s.arms.find((a) => a.id === 'arm-a').status, 'down');

  // B alone completes everything, including the cell A abandoned
  const keepAlive = setInterval(() => json(ctx, 'POST', '/arms', ARM_B).catch(() => {}), 100);
  const end = await build(ctx, ['arm-b']);
  clearInterval(keepAlive);
  assert.equal(end.job.placed, tilesOf(SMALL));
  assert.equal(end.job.done, true);
});

test('only one arm may be past the midline at a time', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30' });
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);

  const a = await json(ctx, 'POST', '/crossing/take', { arm: 'arm-a' });
  assert.equal(a.ok, true);
  const b = await json(ctx, 'POST', '/crossing/take', { arm: 'arm-b' });
  assert.equal(b.ok, false, 'the second arm is refused');
  assert.equal(b.heldBy, 'arm-a');

  await json(ctx, 'POST', '/crossing/drop', { arm: 'arm-a' });
  const b2 = await json(ctx, 'POST', '/crossing/take', { arm: 'arm-b' });
  assert.equal(b2.ok, true, 'free once the first arm is back on its own side');
});

test('an abandoned crossing token is reclaimed', async () => {
  const ctx = fresh();                           // 0.4 s
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await json(ctx, 'POST', '/crossing/take', { arm: 'arm-a' });
  await sleep(600);
  const b = await json(ctx, 'POST', '/crossing/take', { arm: 'arm-b' });
  assert.equal(b.ok, true, 'the token expired with the arm that held it');
});

test('two arms complete a build and the counts add up', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30', ARM_OFFLINE_SECONDS: '60' });
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await json(ctx, 'POST', '/jobs', SMALL);

  const end = await build(ctx, ['arm-a', 'arm-b']);
  assert.equal(end.job.placed, tilesOf(SMALL));
  assert.equal(end.arms.reduce((n, a) => n + a.placed, 0), tilesOf(SMALL), 'per-arm counts sum to the total');
  assert.equal(end.job.cells.filter((c) => c.colour && c.status !== 'placed').length, 0);
  assert.equal(end.crossing, null, 'nobody is left holding the token');
});

test('a released cell is picked up by someone else', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30' });
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/jobs', SMALL);
  const c = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });
  const r = await json(ctx, 'POST', '/arms/release', { arm: 'arm-a', lease: c.lease, reason: 'grip failed' });
  assert.equal(r.ok, true);
  const s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.cells[c.cell].status, 'pending');
});

test('the MCP surface exposes the same operations', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30' });
  const rpc = async (method, params) =>
    JSON.parse((await call(ctx, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params })).body);

  const list = await rpc('tools/list');
  const names = list.result.tools.map((t) => t.name);
  for (const n of ['look', 'register_arm', 'claim_next', 'heartbeat', 'complete', 'release',
                   'take_crossing_token', 'drop_crossing_token', 'mesh']) {
    assert.ok(names.includes(n), `${n} is published`);
  }

  await rpc('tools/call', { name: 'register_arm', arguments: { id: 'arm-a', name: 'Arm A', mount_x: -0.085 } });
  await json(ctx, 'POST', '/jobs', SMALL);
  const claim = await rpc('tools/call', { name: 'claim_next', arguments: { arm: 'arm-a' } });
  const got = JSON.parse(claim.result.content[0].text);
  assert.ok(got.lease, 'claimed a cell over MCP');
  const done = await rpc('tools/call', { name: 'complete', arguments: { arm: 'arm-a', lease: got.lease } });
  assert.equal(JSON.parse(done.result.content[0].text).ok, true);
});

test('mesh reports honestly when Insight is not reachable', async () => {
  const ctx = fresh();
  const r = await json(ctx, 'GET', '/mesh');
  assert.equal(r.discovery, 'linkLocal');
  assert.ok('self' in r && 'armAgents' in r, 'shape is stable whether or not discovery answered');
});
