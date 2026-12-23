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
 *   - arms stand where the bench for their number puts them (benches.js)
 *   - an arm is offered the nearest open cell in its own part of the board first
 *   - two arms never touch: every move is granted its volume first (space.js)
 */

import { closestPair } from './space.js';
import { cellPosition, canReach, stagingSlots, benchFor, benchSheet } from './workcell.js';

export var EMPTY = 'empty';       // no tile wanted here
export var PENDING = 'pending';   // waiting for an arm
export var CLAIMED = 'claimed';   // an arm holds a lease on it
export var PLACED = 'placed';     // done and verified
export var BLOCKED = 'blocked';   // every arm has tried it or cannot reach it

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
    stock: {},
    done: total === 0,
    startedAt: t, finishedAt: total === 0 ? t : null
  };
}

/* ───────────────────────────── arms ───────────────────────────── */

/**
 * An arm announces itself. Called on start-up and again on every heartbeat, so
 * an arm that was marked offline simply comes back by talking again.
 */
// An arm that does not say where it stands, or what colour it is, used to take
// the same defaults as every other arm: they all registered at (0,0) in the
// same teal, so two agents drew one on top of the other. The workcell already
// knows where arms belong, so hand out the next free mount and a distinct
// colour instead. An arm that states its own mount still gets what it asked
// for.
var ARM_COLOURS = ['#12A594', '#8E4EC6', '#F76B15', '#0091FF', '#E5484D', '#30A46C'];

function sameSpot(a, b) {
  return a && b && Math.abs((a.x || 0) - (b.x || 0)) < 0.001
                && Math.abs((a.y || 0) - (b.y || 0)) < 0.001;
}

/**
 * Stand every arm where the bench for this many arms says (benches.js).
 *
 * A simulated arm goes wherever it is put. A real arm is bolted down and says
 * where (it registers its measured mount): it keeps that mount, takes the bench
 * slot nearest to it, and any gap between the two is reported so a person can
 * fix the bench -- the job check refuses cells it then cannot reach. Arms past
 * the largest bench stand by. Nothing moves while a build is running.
 */
export function layoutArms(state) {
  var bench = plannedBench(state.workcell);
  var n = bench.arm_layout.length;
  var order = bench.slot_order || bench.arm_layout.map(function (x, i) { return i; });
  var ids = Object.keys(state.arms).sort(function (p, q) {
    var a = state.arms[p], b = state.arms[q];
    return ((a.joinedAt || 0) - (b.joinedAt || 0)) || (p < q ? -1 : p > q ? 1 : 0);
  });
  // An arm keeps its slot for good: nobody moves when another arm joins.
  var taken = {};
  ids.forEach(function (id) {
    var arm = state.arms[id], k = arm.bench_slot;
    if (k !== null && k !== undefined && k < n && taken[k] === undefined) taken[k] = id;
    else arm.bench_slot = null;
  });
  var free = order.filter(function (k) { return taken[k] === undefined; });
  // a real arm takes the free slot nearest where it is bolted
  ids.forEach(function (id) {
    var arm = state.arms[id];
    if (!arm.fixed || arm.bench_slot !== null || !free.length) return;
    var best = 0, bestD = Infinity;
    free.forEach(function (k, j) {
      var m = bench.arm_layout[k].mount;
      var d = Math.hypot(m.x - arm.mount.x, m.y - arm.mount.y);
      if (d < bestD) { bestD = d; best = j; }
    });
    arm.bench_slot = free.splice(best, 1)[0];
  });
  // a simulated arm takes the next free slot, in the order that adds the most reach
  ids.forEach(function (id) {
    var arm = state.arms[id];
    if (arm.bench_slot === null && !arm.fixed && free.length) arm.bench_slot = free.shift();
  });
  ids.forEach(function (id) {
    var arm = state.arms[id], k = arm.bench_slot;
    if (k === null || k === undefined) {                 // the bench is full
      arm.standby = true; arm.tray = null;
      if (!arm.fixed) arm.mount = { x: 0.6 + 0.15 * ids.indexOf(id), y: -0.5, yaw_deg: 90, park_heading_deg: 90 };
      return;
    }
    var slot = bench.arm_layout[k];
    arm.standby = false;
    arm.tray = slot.tray;
    if (!arm.fixed) {
      var was = arm.mount;
      arm.mount = { x: slot.mount.x, y: slot.mount.y, yaw_deg: slot.mount.yaw_deg,
                    park_heading_deg: slot.park_heading_deg };
      arm.off_bench_mm = 0;
      // a volume recorded at the old spot is not where the arm is any more
      if (!was || was.x !== arm.mount.x || was.y !== arm.mount.y) arm.space = null;
    } else {
      arm.off_bench_mm = Math.round(Math.hypot(slot.mount.x - arm.mount.x, slot.mount.y - arm.mount.y) * 1000);
      if (arm.mount.park_heading_deg === undefined) arm.mount.park_heading_deg = slot.park_heading_deg;
    }
  });
}

/** The bench the table is laid out for: the most arms it will ever hold. */
export function plannedBench(wc) { return benchFor((wc && wc.planned_arms) || 4); }

/**
 * Can this arm do cell i of this job? In reach, and on the list the bench
 * generator proved safe for its slot: planned by the arm's own solver and clear
 * of every other arm parked (so101-ros tools/bench.py). An arm off the bench --
 * a real one bolted somewhere else -- is judged by reach alone.
 */
export function canDoCell(wc, job, arm, i) {
  if (!arm || arm.standby) return false;
  var cell = job.cells[i];
  var safe = (plannedBench(wc).safe_cells || {})[String(job.size)];
  var k = arm.bench_slot;
  if (!safe || k === null || k === undefined || (arm.fixed && (arm.off_bench_mm || 0) > 15)) {
    return canReach(wc, arm, cell.at);
  }
  // the bench generator planned this very cell with the arm's own solver, at
  // every height, from its tray: that is a stronger test than the reach ring
  return safe[k].indexOf(i) >= 0;
}

/**
 * Could this cell still be done -- by an arm on the bench now, or by one that
 * may yet join an empty slot? Only when no arm, present or to come, can do it
 * is a cell given up on.
 */
function stillPossible(state, i) {
  var job = state.job, wc = state.workcell, bench = plannedBench(wc);
  var safe = (bench.safe_cells || {})[String(job.size)];
  var cell = job.cells[i];
  var bySlot = {};
  Object.keys(state.arms).forEach(function (id) {
    var a = state.arms[id];
    if (a.bench_slot !== null && a.bench_slot !== undefined) bySlot[a.bench_slot] = a;
  });
  for (var k = 0; k < bench.arm_layout.length; k++) {
    var arm = bySlot[k];
    if (!arm) { if (!safe || safe[k].indexOf(i) >= 0) return true; continue; }   // an empty slot: someone may come
    if (cell.excluded && cell.excluded[arm.id]) continue;
    if (!canDoCell(wc, job, arm, i)) continue;
    var tray = (job.stock && job.stock[arm.id]) || null;
    if (!tray) return true;
    for (var t = 0; t < tray.length; t++) if (!tray[t].bad && canReach(wc, arm, tray[t].at)) return true;
  }
  // arms with no slot (off the bench) by reach
  var ids = Object.keys(state.arms);
  for (var j = 0; j < ids.length; j++) {
    var o = state.arms[ids[j]];
    if ((o.bench_slot === null || o.bench_slot === undefined) && !o.standby
        && !(cell.excluded && cell.excluded[o.id]) && canDoCell(wc, job, o, i)) return true;
  }
  return false;
}

/** Pending cells no arm on the bench right now can do: waiting for one to join. */
export function waitingCells(state, t, offlineAfter) {
  var job = state.job;
  if (!job) return 0;
  var live = liveArms(state, t, offlineAfter);
  var n = 0;
  for (var i = 0; i < job.cells.length; i++) {
    if (job.cells[i].status !== PENDING) continue;
    var some = false;
    for (var a = 0; a < live.length && !some; a++) some = canDoCell(state.workcell, job, live[a], i);
    if (!some) n++;
  }
  return n;
}

function freeColour(state, id) {
  var used = {};
  Object.keys(state.arms).forEach(function (k) {
    if (k !== id && state.arms[k].colour) used[state.arms[k].colour.toLowerCase()] = true;
  });
  for (var i = 0; i < ARM_COLOURS.length; i++) {
    if (!used[ARM_COLOURS[i].toLowerCase()]) return ARM_COLOURS[i];
  }
  return ARM_COLOURS[Object.keys(state.arms).length % ARM_COLOURS.length];
}

export function registerArm(state, info, t) {
  var id = String(info.id || '').trim();
  if (!id) throw new Error('An arm must register an id.');
  var existing = state.arms[id] || {};

  // An arm that states its mount is a real one, bolted where it was measured:
  // it keeps it. Any other arm is stood where the bench puts it (layoutArms).
  var asked = info.mount;
  var fixed = !!(asked && (Math.abs(asked.x || 0) > 0.001 || Math.abs(asked.y || 0) > 0.001));
  var mount = fixed ? { x: asked.x, y: asked.y, yaw_deg: asked.yaw_deg === undefined ? 90 : asked.yaw_deg }
                    : (existing.mount || null);

  state.arms[id] = {
    id: id,
    name: info.name || existing.name || id,
    colour: info.colour || existing.colour || freeColour(state, id),
    mount: mount,
    fixed: fixed,
    tray: existing.tray || null,
    bench_slot: existing.bench_slot === undefined ? null : existing.bench_slot,
    standby: !!existing.standby,
    joinedAt: existing.joinedAt || t,
    reach_m: info.reach_m || existing.reach_m || state.workcell.reach_m,
    min_reach_m: info.min_reach_m || existing.min_reach_m || state.workcell.min_reach_m,
    node: info.node || existing.node || null,
    agent: info.agent || existing.agent || null,   // where to ask this arm for its pose
    mcp: info.mcp || existing.mcp || null,
    placed: existing.placed || 0,
    // the volume this arm fills survives every heartbeat re-registration
    space: existing.space || null,
    lastSeen: t,
    pose: info.pose || existing.pose || null
  };
  layoutArms(state);
  if (state.job && !state.job.done) restock(state, state.job);
  state.rev++;
  return state.arms[id];
}

function armList(state) {
  return Object.keys(state.arms).map(function (k) { return state.arms[k]; });
}

/** An arm counts as up while it has been heard from recently. */
export function isUp(arm, t, offlineAfter) {
  if ((t - arm.lastSeen) <= offlineAfter) return true;
  // An arm part-way through a move it was granted room for is plainly alive:
  // a real pick and place runs well past a heartbeat interval, and calling the
  // arm dead mid-move would hand its work to another arm reaching into the
  // same place.
  return !!(arm.space && arm.space.kind === 'move' && (t - arm.space.at) <= offlineAfter * 3);
}

export function liveArms(state, t, offlineAfter) {
  return armList(state).filter(function (a) { return isUp(a, t, offlineAfter); });
}

/* ───────────────────────────── the tile supply ───────────────────────────── */

/**
 * Lay out the loose tiles in each arm's staging area.
 *
 * Every arm gets a supply of every colour the design needs, so an arm is never
 * stuck for want of a tile that another arm is sitting next to. Called when a
 * job starts, and again whenever a new arm appears.
 */
export function restock(state, job) {
  if (!job) return;
  job.stock = job.stock || {};

  var colours = {};
  for (var i = 0; i < job.cells.length; i++) {
    if (job.cells[i].colour) colours[job.cells[i].colour] = true;
  }
  var needed = Object.keys(colours).map(Number);
  if (!needed.length) return;

  var ids = Object.keys(state.arms);
  for (var a = 0; a < ids.length; a++) {
    var armId = ids[a];
    if (job.stock[armId]) continue;                    // already stocked
    if (state.arms[armId].standby) continue;
    var slots = stagingSlots(state.workcell, state.arms[armId]);
    var tiles = [];
    for (var k = 0; k < slots.length; k++) {
      tiles.push({ colour: needed[k % needed.length], at: slots[k], taken: false });
    }
    job.stock[armId] = tiles;
  }
}

/** A free tile of this colour in that arm's own staging. -1 when there is none. */
function findTile(job, armId, colour, wc, arm) {
  // Only tiles this arm can actually reach and has not already found missing.
  // A tile handed out without that check is how an arm was sent 254 mm for a
  // tile it could only reach 250 mm for, failed, and was sent again forever.
  var tiles = (job.stock && job.stock[armId]) || [];
  var best = -1, bestD = Infinity;
  for (var i = 0; i < tiles.length; i++) {
    var t = tiles[i];
    if (t.taken || t.bad || t.colour !== colour) continue;
    if (wc && arm && !canReach(wc, arm, t.at)) continue;
    var d = arm && arm.mount ? Math.hypot(t.at[0] - arm.mount.x, t.at[1] - arm.mount.y) : 0;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

/**
 * The arm needs a tile of this colour and its tray has none: top the tray up,
 * as an operator would, in the slot that has stood empty longest -- never the
 * one just emptied, where a tile reappearing looks like the old one coming back.
 */
function topUp(job, armId, colour, wc, arm) {
  var tiles = (job.stock && job.stock[armId]) || [];
  var promised = {};
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (c.status === CLAIMED && c.tile && c.tile.arm === armId) promised[c.tile.index] = true;
  }
  var best = -1, oldest = Infinity;
  for (var k = 0; k < tiles.length; k++) {
    var t = tiles[k];
    if (!t.taken || t.bad || promised[k]) continue;
    if (wc && arm && !canReach(wc, arm, t.at)) continue;
    var when = t.emptiedAt || 0;
    if (when < oldest) { oldest = when; best = k; }
  }
  if (best < 0) return -1;
  tiles[best].colour = colour;
  tiles[best].taken = false;
  tiles[best].refilledAt = Date.now() / 1000;
  return best;
}

/**
 * Refill an emptied tray slot with whichever colour the remaining work needs
 * most. A tray holds 18 tiles; without refilling, any design needing more than
 * the trays hold simply stopped part-way.
 */
function refill(job, armId, index, wc, arm) {
  var tiles = job.stock && job.stock[armId];
  if (!tiles || !tiles[index]) return;
  var colour = neededBy(job, armId, wc, arm);
  if (colour === null) return;                     // nothing more this arm can use
  tiles[index].colour = colour;
  tiles[index].taken = false;
}

/**
 * The colour this arm is shortest of: wanted by pending cells it can reach,
 * minus tiles of that colour already sitting in its own tray. Judged per arm,
 * because a tray only serves the arm beside it -- topping it up with what the
 * other arm needs is how a build stalled at 51 of 64.
 */
function neededBy(job, armId, wc, arm) {
  var want = {};
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (!c.colour || c.status !== PENDING) continue;
    if (c.excluded && c.excluded[armId]) continue;
    if (wc && arm && !canDoCell(wc, job, arm, i)) continue;
    want[c.colour] = (want[c.colour] || 0) + 1;
  }
  ((job.stock && job.stock[armId]) || []).forEach(function (t) {
    if (!t.taken && !t.bad && want[t.colour]) want[t.colour]--;
  });
  var pick = null, most = 0;
  Object.keys(want).forEach(function (k) { if (want[k] > most) { most = want[k]; pick = Number(k); } });
  return pick;
}

/**
 * The arm has work it could do but no tile of the right colour: swap out a
 * spare it can reach whose colour none of its remaining cells want. On a real
 * bench this is the operator topping up a tray; without it an arm holding only
 * wrong-coloured tiles never uses one, so never gets a refill either.
 */
function retint(job, armId, colour, wc, arm) {
  var tiles = (job.stock && job.stock[armId]) || [];
  var wanted = {};
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (c.colour && c.status === PENDING && !(c.excluded && c.excluded[armId])
        && (!wc || !arm || canDoCell(wc, job, arm, i))) wanted[c.colour] = (wanted[c.colour] || 0) + 1;
  }
  var have = {};
  tiles.forEach(function (t) { if (!t.taken && !t.bad) have[t.colour] = (have[t.colour] || 0) + 1; });
  for (var k = 0; k < tiles.length; k++) {
    var t = tiles[k];
    if (t.taken || t.bad || t.colour === colour) continue;
    if (wc && arm && !canReach(wc, arm, t.at)) continue;
    if ((have[t.colour] || 0) > (wanted[t.colour] || 0)) { t.colour = colour; return k; }
  }
  return -1;
}

/** Cells nobody can do are blocked, so a build always ends instead of stalling. */
function settle(state, t) {
  var job = state.job;
  if (!job) return;
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (c.status === PENDING && !stillPossible(state, i)) c.status = BLOCKED;
  }
  recount(job);
  if (!job.done && job.placed + job.blocked >= job.total) { job.done = true; job.finishedAt = t; }
}

/** Put a reserved tile back on the pile when its cell is handed back. */
function returnTile(job, cell) {
  if (!cell || !cell.tile || !job || !job.stock) return;
  var tiles = job.stock[cell.tile.arm];
  if (tiles && tiles[cell.tile.index]) tiles[cell.tile.index].taken = false;
  cell.tile = null;
}

/** Where every loose tile is, per arm, so a viewer can draw the staging area. */
function stagingFor(state) {
  var job = state.job, out = {};
  var ids = Object.keys(state.arms);
  for (var a = 0; a < ids.length; a++) {
    var armId = ids[a];
    var tiles = job && job.stock ? job.stock[armId] : null;
    if (tiles) {
      // A tile promised to a claimed cell is still physically in the tray until
      // the arm's fingers close on it. Say so, so the view does not lift it out
      // of the tray the moment the cell is claimed, seconds before the arm
      // gets there.
      var promised = {};
      if (job) {
        for (var c = 0; c < job.cells.length; c++) {
          var cell = job.cells[c];
          if (cell.status === CLAIMED && cell.tile && cell.tile.arm === armId) promised[cell.tile.index] = c;
        }
      }
      out[armId] = tiles.map(function (t, i) {
        var o = { colour: t.colour, at: t.at, taken: !!t.taken };
        if (t.refilledAt) o.refilledAt = t.refilledAt;
        if (promised[i] !== undefined) o.claimedFor = promised[i];
        return o;
      });
    } else {
      out[armId] = (state.arms[armId].standby ? [] : stagingSlots(state.workcell, state.arms[armId]))
        .map(function (at) { return { colour: 0, at: at, taken: false }; });
    }
  }
  return out;
}

/** How many loose tiles of each colour are left, per arm. */
function stockSummary(job) {
  var out = {}, ids = Object.keys(job.stock || {});
  for (var a = 0; a < ids.length; a++) {
    var byColour = {}, tiles = job.stock[ids[a]];
    for (var i = 0; i < tiles.length; i++) {
      if (!tiles[i].taken) byColour[tiles[i].colour] = (byColour[tiles[i].colour] || 0) + 1;
    }
    out[ids[a]] = byColour;
  }
  return out;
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
        returnTile(job, c);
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
  var placed = 0, claimed = 0, blocked = 0;
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (!c.colour) continue;
    if (c.status === PLACED) placed++;
    else if (c.status === CLAIMED) claimed++;
    else if (c.status === BLOCKED) blocked++;
  }
  job.placed = placed; job.claimed = claimed; job.blocked = blocked;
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
  if (arm.standby) return null;                 // more arms than the bench uses
  var live = liveArms(state, t, opts.offlineAfter).filter(function (a) { return !a.standby; });

  var best = null, bestScore = Infinity;
  for (var i = 0; i < job.cells.length; i++) {
    var c = job.cells[i];
    if (c.status !== PENDING) continue;
    if (c.excluded && c.excluded[armId]) continue;      // this arm already failed it
    if (!canDoCell(wc, job, arm, i)) continue;
    if (findTile(job, armId, c.colour, wc, arm) < 0
        && retint(job, armId, c.colour, wc, arm) < 0
        && topUp(job, armId, c.colour, wc, arm) < 0) continue;  // no tile it can reach

    // Share the work. Cells only this arm can do come first; cells several arms
    // can do are left for whichever is free, so no arm stands idle while there
    // is work it could do, and none is left with a backlog only it can clear.
    // Every cell offered is on this arm's safe list (canDoCell): doing it never
    // brings it near another arm parked, so waiting for room always ends.
    var others = 0;
    for (var o = 0; o < live.length; o++) {
      if (live[o].id !== armId && canDoCell(wc, job, live[o], i)) others++;
    }
    var d = Math.hypot(c.at[0] - (arm.mount ? arm.mount.x : 0), c.at[1] - (arm.mount ? arm.mount.y : 0));
    var score = others * 1.0 + d;               // 1 m per competing arm outweighs any distance
    if (score < bestScore) { bestScore = score; best = { index: i, crossing: false }; }
  }
  if (!best) return null;

  var cell = job.cells[best.index];
  var tileIndex = findTile(job, armId, cell.colour, wc, arm);
  var tile = job.stock[armId][tileIndex];
  tile.taken = true;
  var lease = {
    token: leaseToken(t, armId),
    arm: armId,
    grantedAt: t,
    expiresAt: t + opts.leaseSeconds
  };
  cell.status = CLAIMED; cell.arm = armId; cell.lease = lease;
  cell.tile = { arm: armId, index: tileIndex };

  recount(job); state.rev++;

  return {
    cell: best.index,
    row: Math.floor(best.index / job.cols),
    col: best.index % job.cols,
    colour: cell.colour,
    at: cell.at,
    tile_at: tile.at,              // where to pick it up from
    tile: armId + '-' + tileIndex,
    crossing: best.crossing,
    lease: lease.token,
    expiresAt: lease.expiresAt,
    side: null
  };
}

function job_of(state) { return state.job; }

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
  var from = c.tile;
  c.status = PLACED; c.lease = null; c.tile = null;
  // The slot stays empty. It used to be refilled at once, so a fresh tile
  // appeared in the very spot the last one had just been lifted from. Trays
  // are topped up only when an arm needs a tile it has not got (topUp).
  if (from && state.job.stock[from.arm] && state.job.stock[from.arm][from.index]) {
    state.job.stock[from.arm][from.index].emptiedAt = t;
  }
  if (state.arms[armId]) { state.arms[armId].placed++; state.arms[armId].lastSeen = t; }
  if (state.crossing && state.crossing.arm === armId) state.crossing = null;
  settle(state, t);
  state.rev++;
  return { ok: true, cell: i, done: state.job.done };
}

/** It did not work out. Put the cell back for someone else. */
export function release(state, armId, token, t, reason, failed) {
  var i = heldCell(state.job, armId, token);
  if (i < 0) return { ok: false, reason: 'That lease is no longer yours.' };
  var c = state.job.cells[i];

  // What went wrong decides what is never tried again. A failed pick condemns
  // the tray slot (the tile is out of reach, or not there); a failed place
  // condemns this cell for this arm. Without this the arm was handed the same
  // impossible job on every tick and bobbed up and down indefinitely.
  if (failed === 'pick' && c.tile && state.job.stock[c.tile.arm]) {
    var slot = state.job.stock[c.tile.arm][c.tile.index];
    if (slot) { slot.bad = true; slot.taken = true; slot.why = reason || null; }
    c.tile = null;
  } else if (failed === 'place') {
    c.excluded = c.excluded || {};
    c.excluded[armId] = reason || true;
    returnTile(job_of(state), c);
  } else {
    returnTile(job_of(state), c);
  }
  c.status = PENDING; c.arm = null; c.lease = null;
  if (state.arms[armId]) state.arms[armId].lastSeen = t;
  if (state.crossing && state.crossing.arm === armId) state.crossing = null;
  settle(state, t);
  state.rev++;
  return { ok: true, cell: i, reason: reason || null, blocked: c.status === BLOCKED };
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
  var planned = (state.workcell && state.workcell.planned_arms) || 4;
  var present = Object.keys(state.arms).filter(function (k) { return !state.arms[k].standby; }).length;
  return {
    job: job ? {
      id: job.id, size: job.size, rows: job.rows, cols: job.cols,
      cells: (function () {
        var live = liveArms(state, t, opts.offlineAfter);
        return job.cells.map(function (c, i) {
          var o = { colour: c.colour, status: c.status, arm: c.arm };
          if (c.status === PENDING) {
            var some = false;
            for (var a = 0; a < live.length && !some; a++) some = canDoCell(state.workcell, job, live[a], i);
            if (!some) o.waiting = true;           // no arm on the bench can do it: needs another
          }
          return o;
        });
      })(),
      total: job.total, placed: job.placed, claimed: job.claimed,
      blocked: job.blocked || 0,
      // pending cells no arm on the bench now can do: they wait for one to join
      waiting: waitingCells(state, t, opts.offlineAfter),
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
        fixed: !!a.fixed,              // a real arm, bolted where it was measured
        standby: !!a.standby,          // more arms than the bench uses
        bench_slot: a.bench_slot,
        off_bench_mm: a.off_bench_mm || 0,
        node: a.node,
        agent: a.agent,
        space: a.space ? { kind: a.space.kind, capsules: a.space.capsules.length } : null,
        detail: !up ? 'offline'
          : cell >= 0 ? 'cell r' + (Math.floor(cell / job.cols) + 1) + 'c' + (cell % job.cols + 1)
          : 'idle',
        lastSeen: Math.round((t - a.lastSeen) * 10) / 10
      };
    }),
    workcell: state.workcell,
    staging: stagingFor(state),
    stock: job && job.stock ? stockSummary(job) : null,
    crossing: state.crossing ? { heldBy: state.crossing.arm } : null,
    // the closest any two arms' volumes come right now, in millimetres
    closest_gap_mm: (function () { var c = closestPair(state); return c ? Math.round(c.gap_m * 1000) : null; })(),
    // the bench these arms make, and how to set it up for real
    bench: (function () {
      var b = benchSheet(planned, job ? { size: job.size, cells: job.cells.map(function (c) { return c.colour; }) } : null);
      b.arms_present = present;
      return b;
    })(),
    rev: state.rev
  };
}

function heldCellOf(job, armId) {
  for (var i = 0; i < job.cells.length; i++) {
    if (job.cells[i].status === CLAIMED && job.cells[i].arm === armId) return i;
  }
  return -1;
}
