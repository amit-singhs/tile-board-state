/**
 * The board: cells, tiles, arms, leases and the crossing token.
 *
 * This is the whole shared world. Everything here is a pure function over a
 * plain state object and a clock, so the mim can load the state, apply one
 * operation, save it, and be invoked again from scratch on the next request.
 * No background loop, no timers: leases expire because the clock moved on.
 *
 * The rules this enforces, in one place:
 *   - a cell is held by at most one arm at a time, under a lease with a deadline
 *   - an arm that stops renewing loses its cell back to the pool
 *   - an arm is offered the nearest open cell on its own side of the table first
 *   - at most one arm may be past the midline, and only while holding the token
 */

import {
  cellPosition, canReach, midline, sideOf, needsCrossing
} from './workcell.js';

export var EMPTY = 'empty';       // no tile wanted here
export var PENDING = 'pending';   // waiting for an arm
export var CLAIMED = 'claimed';   // an arm holds a lease on it
export var PLACED = 'placed';     // done and verified

/* ───────────────────────────── state ───────────────────────────── */

export function newState(workcell) {
  return { schema: 1, workcell: workcell, job: null, arms: {}, crossing: null, rev: 0 };
}

export function newJob(workcell, design, t) {
  var size = design.size;
  var cells = [], total = 0;
  for (var i = 0; i < design.cells.length; i++) {
    var colour = design.cells[i] | 0;
    if (colour) total++;
    cells.push({
      colour: colour,
      status: colour ? PENDING : EMPTY,
      arm: null,
      lease: null,
      at: cellPosition(workcell, i, size, size)
    });
  }
  return {
    id: 'job-' + Math.floor(t * 1000).toString(36),
    size: size, rows: size, cols: size,
    cells: cells,
    total: total, placed: 0, claimed: 0,
    done: total === 0,
    startedAt: t, finishedAt: total === 0 ? t : null
  };
}

/* ───────────────────────────── arms ───────────────────────────── */

/**
 * An arm announces itself. Called on start-up and again on every heartbeat, so
 * an arm that was marked offline simply comes back by talking again.
 */
export function registerArm(state, info, t) {
  var id = String(info.id || '').trim();
  if (!id) throw new Error('An arm must register an id.');
  var existing = state.arms[id] || {};
  state.arms[id] = {
    id: id,
    name: info.name || existing.name || id,
    colour: info.colour || existing.colour || '#12A594',
    mount: info.mount || existing.mount || { x: 0, y: 0, yaw_deg: 0 },
    reach_m: info.reach_m || existing.reach_m || state.workcell.reach_m,
    node: info.node || existing.node || null,
    mcp: info.mcp || existing.mcp || null,
    placed: existing.placed || 0,
    lastSeen: t,
    pose: info.pose || existing.pose || null
  };
  state.rev++;
  return state.arms[id];
}

function armList(state) {
  return Object.keys(state.arms).map(function (k) { return state.arms[k]; });
}

/** An arm counts as up while it has been heard from recently. */
export function isUp(arm, t, offlineAfter) {
  return (t - arm.lastSeen) <= offlineAfter;
}

export function liveArms(state, t, offlineAfter) {
  return armList(state).filter(function (a) { return isUp(a, t, offlineAfter); });
}

/* ───────────────────────────── expiry ───────────────────────────── */

/**
 * Hand back everything whose deadline has passed. This is the entire failure
 * story: one clock check covers a crashed arm, a dropped network, a jammed
 * motor and a pulled plug, with no health checks and no special cases.
 */
export function reap(state, t) {
  var freed = [], job = state.job, i;
  if (job) {
    for (i = 0; i < job.cells.length; i++) {
      var c = job.cells[i];
      if (c.status === CLAIMED && c.lease && t > c.lease.expiresAt) {
        c.status = PENDING; c.arm = null; c.lease = null;
        freed.push(i);
      }
    }
    if (freed.length) { recount(job); state.rev++; }
  }
  if (state.crossing && t > state.crossing.expiresAt) {
    state.crossing = null;
    state.rev++;
  }
  return freed;
}

function recount(job) {
  var placed = 0, claimed = 0;
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (!c.colour) continue;
    if (c.status === PLACED) placed++;
    else if (c.status === CLAIMED) claimed++;
  }
  job.placed = placed; job.claimed = claimed;
}

/* ───────────────────────────── claiming ───────────────────────────── */

function leaseToken(t, armId) {
  return armId + '-' + Math.floor(t * 1000).toString(36) + '-' + Math.floor(Math.random() * 1e6).toString(36);
}

/**
 * Offer this arm one cell to work on, nearest first, its own side before the
 * other. Returns null when there is nothing it may take right now, which is a
 * normal answer, not an error: the arm simply asks again.
 */
export function claimNext(state, armId, t, opts) {
  var arm = state.arms[armId];
  if (!arm) throw new Error('Unknown arm: ' + armId + '. Register before claiming.');
  var job = state.job;
  if (!job || job.done) return null;

  var wc = state.workcell;
  var live = liveArms(state, t, opts.offlineAfter);
  var mid = midline(live);
  var mine = sideOf(mid, arm);
  var holdsToken = !!(state.crossing && state.crossing.arm === armId);
  var tokenFree = !state.crossing || holdsToken;

  var best = null, bestScore = Infinity;
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (c.status !== PENDING) continue;
    if (!canReach(wc, arm, c.at)) continue;

    var crossing = needsCrossing(mid, arm, c.at, null);
    if (crossing && !tokenFree) continue;         // someone else is over there

    // own side first, then nearest to this arm's mount
    var dx = c.at[0] - (arm.mount ? arm.mount.x : 0);
    var dy = c.at[1] - (arm.mount ? arm.mount.y : 0);
    var score = (crossing ? 1e6 : 0) + Math.sqrt(dx * dx + dy * dy);
    if (score < bestScore) { bestScore = score; best = { index: i, crossing: crossing }; }
  }
  if (!best) return null;

  var cell = job.cells[best.index];
  var lease = {
    token: leaseToken(t, armId),
    arm: armId,
    grantedAt: t,
    expiresAt: t + opts.leaseSeconds
  };
  cell.status = CLAIMED; cell.arm = armId; cell.lease = lease;

  if (best.crossing) {
    state.crossing = { arm: armId, cell: best.index, expiresAt: lease.expiresAt };
  }
  recount(job); state.rev++;

  return {
    cell: best.index,
    row: Math.floor(best.index / job.cols),
    col: best.index % job.cols,
    colour: cell.colour,
    at: cell.at,
    crossing: best.crossing,
    lease: lease.token,
    expiresAt: lease.expiresAt,
    side: mine
  };
}

function heldCell(job, armId, token) {
  if (!job) return -1;
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (c.status === CLAIMED && c.arm === armId && c.lease && c.lease.token === token) return i;
  }
  return -1;
}

/** Push the deadline out. An arm that keeps doing this keeps its cell. */
export function renew(state, armId, token, t, opts) {
  var arm = state.arms[armId];
  if (arm) { arm.lastSeen = t; state.rev++; }
  var i = heldCell(state.job, armId, token);
  if (i < 0) return { ok: false, reason: 'That lease is no longer yours. Claim again.' };
  state.job.cells[i].lease.expiresAt = t + opts.leaseSeconds;
  if (state.crossing && state.crossing.arm === armId) state.crossing.expiresAt = t + opts.leaseSeconds;
  state.rev++;
  return { ok: true, cell: i, expiresAt: t + opts.leaseSeconds };
}

/** The tile is down and verified. */
export function complete(state, armId, token, t) {
  var i = heldCell(state.job, armId, token);
  if (i < 0) return { ok: false, reason: 'That lease is no longer yours. Claim again.' };
  var c = state.job.cells[i];
  c.status = PLACED; c.lease = null;
  if (state.arms[armId]) { state.arms[armId].placed++; state.arms[armId].lastSeen = t; }
  if (state.crossing && state.crossing.arm === armId) state.crossing = null;
  recount(state.job);
  if (state.job.placed >= state.job.total) { state.job.done = true; state.job.finishedAt = t; }
  state.rev++;
  return { ok: true, cell: i, done: state.job.done };
}

/** It did not work out. Put the cell back for someone else. */
export function release(state, armId, token, t, reason) {
  var i = heldCell(state.job, armId, token);
  if (i < 0) return { ok: false, reason: 'That lease is no longer yours.' };
  var c = state.job.cells[i];
  c.status = PENDING; c.arm = null; c.lease = null;
  if (state.arms[armId]) state.arms[armId].lastSeen = t;
  if (state.crossing && state.crossing.arm === armId) state.crossing = null;
  recount(state.job); state.rev++;
  return { ok: true, cell: i, reason: reason || null };
}

/* ───────────────────────────── crossing token ───────────────────────────── */

/**
 * There is exactly one token. Holding it is the only way to put any part of
 * yourself past the midline, so two arms can never share that space. This is
 * exclusion by construction rather than collision detection, which matters on
 * hardware with no force sensing worth trusting.
 */
export function takeCrossingToken(state, armId, t, opts) {
  if (!state.arms[armId]) throw new Error('Unknown arm: ' + armId);
  if (state.crossing && state.crossing.arm !== armId) {
    return { ok: false, heldBy: state.crossing.arm, retryAfter: Math.max(0, state.crossing.expiresAt - t) };
  }
  state.crossing = { arm: armId, cell: state.crossing ? state.crossing.cell : null, expiresAt: t + opts.leaseSeconds };
  state.rev++;
  return { ok: true, expiresAt: state.crossing.expiresAt };
}

export function dropCrossingToken(state, armId) {
  if (state.crossing && state.crossing.arm === armId) { state.crossing = null; state.rev++; }
  return { ok: true };
}

/* ───────────────────────────── views ───────────────────────────── */

/** What the UI polls. Deliberately the same shape canvas-ui already expects. */
export function publicState(state, t, opts) {
  var job = state.job;
  var live = liveArms(state, t, opts.offlineAfter);
  var mid = midline(live);
  return {
    job: job ? {
      id: job.id, size: job.size, rows: job.rows, cols: job.cols,
      cells: job.cells.map(function (c) {
        return { colour: c.colour, status: c.status, arm: c.arm };
      }),
      total: job.total, placed: job.placed, claimed: job.claimed,
      done: job.done, startedAt: job.startedAt
    } : null,
    arms: armList(state).map(function (a) {
      var up = isUp(a, t, opts.offlineAfter);
      var cell = job ? heldCellOf(job, a.id) : -1;
      return {
        id: a.id, name: a.name, colour: a.colour,
        status: !up ? 'down' : cell >= 0 ? 'working' : 'idle',
        placed: a.placed,
        mount: a.mount,
        node: a.node,
        detail: !up ? 'offline'
          : cell >= 0 ? 'cell r' + (Math.floor(cell / job.cols) + 1) + 'c' + (cell % job.cols + 1)
          : 'idle',
        lastSeen: Math.round((t - a.lastSeen) * 10) / 10
      };
    }),
    crossing: state.crossing ? { heldBy: state.crossing.arm } : null,
    midline: mid,
    rev: state.rev
  };
}

function heldCellOf(job, armId) {
  for (var i = 0; i < job.cells.length; i++) {
    if (job.cells[i].status === CLAIMED && job.cells[i].arm === armId) return i;
  }
  return -1;
}
