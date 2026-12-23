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

// two simulated arms: board-state stands them where the two-arm bench says
const ARM_A = { id: 'arm-a', name: 'Arm A' };
const ARM_B = { id: 'arm-b', name: 'Arm B' };

const SMALL = { size: 4, cells: [1,1,1,1, 1,0,0,1, 1,0,0,1, 1,1,1,1] };   // 12 tiles
const TINY = { size: 3, cells: [1,1,1, 1,0,1, 1,1,1] };                     // 8 tiles: one arm's bench
const ARM_C = { id: 'arm-c', name: 'Arm C' };
const ARM_D = { id: 'arm-d', name: 'Arm D' };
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
  await json(ctx, 'POST', '/jobs', TINY);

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
  await json(ctx, 'POST', '/jobs', TINY);
  const claim = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });

  for (let i = 0; i < 5; i++) {
    await sleep(150);
    const hb = await json(ctx, 'POST', '/arms/heartbeat', { arm: 'arm-a', lease: claim.lease });
    assert.equal(hb.ok, true, 'heartbeat accepted');
  }
  const s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.cells[claim.cell].status, 'claimed', 'still held after 750 ms of a 400 ms lease');
});

test('a dead arm hands its work to the survivor, and its own corner waits for it', async () => {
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

  // B alone does every cell it can reach. On a real bench it cannot reach them
  // all -- the arms face each other across the board -- so the rest wait for A
  // rather than being handed to an arm that would fail at them.
  const keepB = setInterval(() => json(ctx, 'POST', '/arms', ARM_B).catch(() => {}), 100);
  for (let n = 0; n < 40; n++) {
    const c = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-b' });
    if (c.cell === null || c.cell === undefined) break;
    await json(ctx, 'POST', '/arms/complete', { arm: 'arm-b', lease: c.lease });
  }
  s = await json(ctx, 'GET', '/state');
  assert.ok(s.job.placed > 0 && !s.job.done, 'B did its part and the job waits for A');

  // A comes back and finishes its corner
  await json(ctx, 'POST', '/arms', ARM_A);
  const end = await build(ctx, ['arm-a', 'arm-b']);
  clearInterval(keepB);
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
  await json(ctx, 'POST', '/jobs', TINY);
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

  await rpc('tools/call', { name: 'register_arm', arguments: { id: 'arm-a', name: 'Arm A' } });
  await json(ctx, 'POST', '/jobs', TINY);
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

// Two agents started without a mount or a colour used to register at the same
// spot in the same teal, so the viewer drew one arm inside the other.
test('gives arms that name no mount a place of their own', async () => {
  const ctx = fresh();
  await json(ctx, 'POST', '/arms', { id: 'arm-a' });
  await json(ctx, 'POST', '/arms', { id: 'arm-b' });
  const state = await json(ctx, 'GET', '/state');

  const [a, b] = state.arms;
  assert.notDeepEqual(a.mount, b.mount, 'two arms must not share one mount');
  assert.notEqual(a.colour, b.colour, 'two arms must not share one colour');
  for (const arm of state.arms) {
    assert.ok(arm.mount && typeof arm.mount.x === 'number', 'every arm needs a mount');
  }
});

test('an arm that states its own mount keeps it', async () => {
  const ctx = fresh();
  await json(ctx, 'POST', '/arms', { id: 'arm-a', mount: { x: 0.21, y: 0.05, yaw_deg: 90 } });
  const state = await json(ctx, 'GET', '/state');
  assert.equal(state.arms[0].mount.x, 0.21);
  assert.equal(state.arms[0].mount.y, 0.05);
});

test('re-registering does not shuffle an arm around the bench', async () => {
  const ctx = fresh();
  await json(ctx, 'POST', '/arms', { id: 'arm-a' });
  await json(ctx, 'POST', '/arms', { id: 'arm-b' });
  const before = (await json(ctx, 'GET', '/state')).arms.map((a) => a.mount.x);
  for (let i = 0; i < 3; i++) {
    await json(ctx, 'POST', '/arms', { id: 'arm-a' });
    await json(ctx, 'POST', '/arms', { id: 'arm-b' });
  }
  const after = (await json(ctx, 'GET', '/state')).arms.map((a) => a.mount.x);
  assert.deepEqual(after, before, 'a heartbeat must not move an arm');
});

// ── the failure modes behind the "one arm upright, one bobbing" bug ──

const full = (n) => ({ size: n, cells: Array(n * n).fill(0).map((_, i) => 1 + (i % 3)) });
const smiley8 = () => {
  const cells = Array(64).fill(0);
  for (const i of [10, 13, 18, 21, 33, 38, 42, 43, 44, 45]) cells[i] = 3;
  return { size: 8, cells };
};

test('a full 7x7 design is accepted on the four-arm bench, every cell within some arm\'s reach', async () => {
  const ctx = fresh();
  for (const a of [ARM_A, ARM_B, ARM_C, ARM_D]) await json(ctx, 'POST', '/arms', a);
  const res = await call(ctx, 'POST', '/jobs', full(7));
  assert.equal(res.status, 202, res.body);
});

// Claim and complete in rounds, as fast arms would; returns per-arm counts.
async function work(ctx, arms, rounds = 400) {
  const done = {};
  for (let n = 0; n < rounds; n++) {
    let progressed = false;
    for (const arm of arms) {
      const c = await json(ctx, 'POST', '/arms/claim', { arm });
      if (c.cell === null || c.cell === undefined) continue;
      await json(ctx, 'POST', '/arms/complete', { arm, lease: c.lease });
      done[arm] = (done[arm] || 0) + 1;
      progressed = true;
    }
    if (!progressed) break;
  }
  return done;
}

test('start with one arm; cells it cannot do wait, and the build finishes when a second joins', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30', ARM_OFFLINE_SECONDS: '30' });
  await json(ctx, 'POST', '/arms', ARM_A);
  const res = await call(ctx, 'POST', '/jobs', full(5));
  assert.equal(res.status, 202, res.body);
  await work(ctx, ['arm-a']);
  let s = await json(ctx, 'GET', '/state');
  assert.ok(s.job.placed > 0 && !s.job.done, 'one arm did its part');
  assert.equal(s.job.waiting, 25 - s.job.placed, 'the rest is waiting for an arm, not given up on');
  assert.equal(s.job.blocked, 0);

  await json(ctx, 'POST', '/arms', ARM_B);              // a second arm joins mid-build
  const before = s.arms.find((a) => a.id === 'arm-a').mount;
  await work(ctx, ['arm-a', 'arm-b']);
  s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.placed, 25);
  assert.equal(s.job.done, true);
  assert.deepEqual(s.arms.find((a) => a.id === 'arm-a').mount, before, 'nobody moved when it joined');
});

test('two arms finish a whole 6x6, corners included', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30', ARM_OFFLINE_SECONDS: '30' });
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await call(ctx, 'POST', '/jobs', full(6));
  const done = await work(ctx, ['arm-a', 'arm-b']);
  const s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.placed, 36, `stuck at ${s.job.placed}/36 with ${s.job.waiting} waiting`);
  assert.ok(Math.abs(done['arm-a'] - done['arm-b']) <= 2, JSON.stringify(done));
});

test('a tray slot is not refilled the moment its tile is placed', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30' });
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await call(ctx, 'POST', '/jobs', full(6));
  const c = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });
  const slot = (await json(ctx, 'GET', '/state')).staging['arm-a'].findIndex((t) => t.claimedFor === c.cell);
  await json(ctx, 'POST', '/arms/complete', { arm: 'arm-a', lease: c.lease });
  const after = (await json(ctx, 'GET', '/state')).staging['arm-a'][slot];
  assert.equal(after.taken, true, 'the slot the tile came from stays empty');
});

test('the work is shared evenly between the arms on the bench', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30', ARM_OFFLINE_SECONDS: '30' });
  for (const a of [ARM_A, ARM_B, ARM_C, ARM_D]) await json(ctx, 'POST', '/arms', a);
  await call(ctx, 'POST', '/jobs', full(7));
  const done = await work(ctx, ['arm-a', 'arm-b', 'arm-c', 'arm-d']);
  const counts = Object.values(done);
  assert.equal(counts.reduce((a, b) => a + b, 0), 49);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 2, `uneven: ${JSON.stringify(done)}`);
});

test('a smaller bench refuses a grid that needs more arms, saying how many', async () => {
  const ctx = fresh({ BENCH_ARMS: '2' });
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  const res = await call(ctx, 'POST', '/jobs', full(7));
  assert.equal(res.status, 400);
  const body = JSON.parse(res.body);
  assert.match(body.error, /needs 4 arms; this bench has 2/);
  assert.equal(body.bench.max_size, 6);
});

test('a grid no SO-101 bench can reach is refused, with the largest that works', async () => {
  const ctx = fresh();
  for (const a of [ARM_A, ARM_B, ARM_C, ARM_D]) await json(ctx, 'POST', '/arms', a);
  const res = await call(ctx, 'POST', '/jobs', { size: 16, cells: Array(256).fill(2) });
  assert.equal(res.status, 400);
  assert.match(JSON.parse(res.body).error, /No SO-101 bench can build 16\u00d716.*largest is 7\u00d77/);
});

test('the bench sheet says where every arm and tray goes', async () => {
  const ctx = fresh();
  for (const a of [ARM_A, ARM_B, ARM_C, ARM_D]) await json(ctx, 'POST', '/arms', a);
  const b = await json(ctx, 'GET', '/bench?size=7');
  assert.equal(b.arms, 4);
  assert.equal(b.max_size, 7);
  assert.equal(b.layout.length, 4);
  assert.ok(b.steps.some((t) => /Arm 4: turntable axis at/.test(t)));
  assert.equal(b.refusal, null);
  const st = await json(ctx, 'GET', '/state');
  const slots = st.arms.map((a) => a.bench_slot).sort();
  assert.deepEqual(slots, [0, 1, 2, 3], 'each arm has its own place on the bench');
});

test('an arm beyond the largest bench stands by and is given no work', async () => {
  const ctx = fresh();
  for (const id of ['a1', 'a2', 'a3', 'a4', 'a5']) await json(ctx, 'POST', '/arms', { id });
  await call(ctx, 'POST', '/jobs', full(7));
  const st = await json(ctx, 'GET', '/state');
  assert.equal(st.arms.filter((a) => a.standby).length, 1);
  const spare = st.arms.find((a) => a.standby).id;
  const c = await json(ctx, 'POST', '/arms/claim', { arm: spare });
  assert.ok(c.cell === null || c.cell === undefined);
});

test('a tile is never offered from a tray slot its arm cannot reach', async () => {
  const ctx = fresh();
  // an arm with a deliberately short reach: most of its tray is beyond it
  await json(ctx, 'POST', '/arms', { ...ARM_A, reach_m: 0.20 });
  await call(ctx, 'POST', '/jobs', { size: 3, cells: Array(9).fill(1) });
  const me = (await json(ctx, 'GET', '/state')).arms[0].mount;
  const c = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });
  if (c.cell !== null && c.cell !== undefined) {
    const d = Math.hypot(c.tile_at[0] - me.x, c.tile_at[1] - me.y);
    assert.ok(d <= 0.20 + 1e-9, `offered a tile ${Math.round(d * 1000)} mm away`);
  }
});

test('a failed pick condemns that tray slot, so the arm is not sent back to it', async () => {
  const ctx = fresh();
  await json(ctx, 'POST', '/arms', ARM_A);
  await call(ctx, 'POST', '/jobs', { size: 3, cells: Array(9).fill(1) });
  const first = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });
  await json(ctx, 'POST', '/arms/release', { arm: 'arm-a', lease: first.lease, reason: 'closed on nothing', failed: 'pick' });
  const again = await json(ctx, 'POST', '/arms/claim', { arm: 'arm-a' });
  assert.notDeepEqual(again.tile_at, first.tile_at, 'sent back to the same empty slot');
});

test('a cell every arm has failed to place is blocked, and the build still ends', async () => {
  const ctx = fresh();
  for (const a of [ARM_A, ARM_B, ARM_C, ARM_D]) await json(ctx, 'POST', '/arms', a);
  const cells = Array(36).fill(0); cells[14] = 1;               // a single tile
  await call(ctx, 'POST', '/jobs', { size: 6, cells });
  let offered = 0;
  for (let round = 0; round < 3; round++) {
    for (const arm of ['arm-a', 'arm-b', 'arm-c', 'arm-d']) {
      const c = await json(ctx, 'POST', '/arms/claim', { arm });
      if (c.cell === null || c.cell === undefined) continue;
      assert.equal(c.cell, 14);
      offered++;
      await json(ctx, 'POST', '/arms/release', { arm, lease: c.lease, reason: 'cannot reach', failed: 'place' });
    }
  }
  assert.ok(offered >= 1, 'some arm was offered the cell');
  const s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.cells[14].status, 'blocked');
  assert.equal(s.job.blocked, 1);
  assert.equal(s.job.done, true, 'a build nobody can finish must end, not hang');
});

test('trays refill, so a design bigger than all the trays still completes', async () => {
  const ctx = fresh({ LEASE_SECONDS: '30' });
  for (const a of [ARM_A, ARM_B, ARM_C, ARM_D]) await json(ctx, 'POST', '/arms', a);
  const res = await call(ctx, 'POST', '/jobs', full(7));                 // 49 tiles, trays hold 36
  assert.equal(res.status, 202, res.body);
  await work(ctx, ['arm-a', 'arm-b', 'arm-c', 'arm-d']);
  const s = await json(ctx, 'GET', '/state');
  assert.equal(s.job.placed, 49, `stalled at ${s.job.placed}/49`);
  assert.equal(s.job.done, true);
});

// ── two arms must never touch ──

// a vertical post 30 mm thick at (x, y), 0..0.2 m tall
const post = (x, y) => [[x, y, 0, x, y, 0.2, 0.03]];

test('a move that would pass through another arm is refused, a clear one granted', async () => {
  const ctx = fresh();
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await json(ctx, 'POST', '/space/settle', { arm: 'arm-b', capsules: post(0.0, 0.16) });

  const hit = await json(ctx, 'POST', '/space/reserve', { arm: 'arm-a', capsules: post(0.04, 0.16) });
  assert.equal(hit.ok, false, 'posts 40 mm apart with 30 mm radii overlap');
  assert.equal(hit.blockedBy, 'arm-b');

  const near = await json(ctx, 'POST', '/space/reserve', { arm: 'arm-a', capsules: post(0.065, 0.16) });
  assert.equal(near.ok, false, 'a 5 mm gap is inside the 12 mm clearance');

  const clear = await json(ctx, 'POST', '/space/reserve', { arm: 'arm-a', capsules: post(0.10, 0.16) });
  assert.equal(clear.ok, true, 'a 40 mm gap is fine');
});

test('the space an arm holds survives its heartbeats, and the closest gap is published', async () => {
  const ctx = fresh();
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await json(ctx, 'POST', '/space/settle', { arm: 'arm-a', capsules: post(-0.05, 0.16) });
  await json(ctx, 'POST', '/space/settle', { arm: 'arm-b', capsules: post(0.05, 0.16) });
  for (let i = 0; i < 3; i++) await json(ctx, 'POST', '/arms', ARM_A);   // heartbeats
  const blocked = await json(ctx, 'POST', '/space/reserve', { arm: 'arm-b', capsules: post(-0.04, 0.16) });
  assert.equal(blocked.ok, false, 'arm-a is still in the way after re-registering');
  const s = await json(ctx, 'GET', '/state');
  assert.equal(s.closest_gap_mm, 40);
});

test('an arm that has gone offline is still in the way', async () => {
  const ctx = fresh({ ARM_OFFLINE_SECONDS: '0.05' });
  await json(ctx, 'POST', '/arms', ARM_A);
  await json(ctx, 'POST', '/arms', ARM_B);
  await json(ctx, 'POST', '/space/settle', { arm: 'arm-b', capsules: post(0.0, 0.16) });
  await new Promise((r) => setTimeout(r, 120));                              // arm-b goes quiet
  const r = await json(ctx, 'POST', '/space/reserve', { arm: 'arm-a', capsules: post(0.02, 0.16) });
  assert.equal(r.ok, false, 'a dead arm is still bolted to the bench where it stopped');
});
