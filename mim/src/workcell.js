/**
 * The workcell: the physical facts both deliverables have to agree on.
 *
 * All lengths are metres in the table frame, with the origin at the middle of
 * the table's back edge, +x to the right as a person facing the arms sees it,
 * and +y toward that person.
 *
 * These numbers come from the SO-101's reach and gripper, so they belong in one
 * place. The arm agents and the simulator read the same values; override the
 * whole object at deploy time with WORKCELL (JSON) if the real bench differs.
 */

import { BENCHES } from './benches.js';

export var DEFAULT_WORKCELL = {
  description: 'SO-101 bench: arms round a shared board, each with its own tile tray',

  // The board sits at the table origin. Its pitch is set by the fingers, not by
  // taste: measured from the official SO-101 meshes, the open moving jaw reaches
  // 23.1 mm from the tile centre at tile height, and a neighbour's near edge is
  // pitch - 8 mm away. 34 mm leaves 2.9 mm. (benches.js, so101-ros/tools/bench.py)
  board: {
    origin: [0.0, 0.0],
    pitch_m: BENCHES.pitch_m,
    tile_size_m: BENCHES.tile_size_m
  },

  // Where arms stand and where their trays are comes from the bench for the
  // number of arms on it (benches.js). This is only the fallback for an arm
  // that has no bench slot.
  staging: { per_arm: true, offset: [0.19, 0.0], width_m: 0.102, depth_m: 0.136 },

  // The pick-and-place ring at tile height, and how far round the shoulder
  // turns: what an arm can serve, measured from its own kinematics.
  reach_m: BENCHES.reach_ring_m[1],
  min_reach_m: BENCHES.reach_ring_m[0],
  pan_limit_deg: BENCHES.pan_limit_deg,
  // The table is laid out for this many arms from the start (BENCH_ARMS).
  // Arms join into its slots one by one, mid-build too, and nobody moves.
  planned_arms: 4,
  travel_height_m: 0.045,

  // the two-arm bench, for judging a design before any arm has registered
  default_mounts: benchFor(2).arm_layout.map(function (a) { return a.mount; })
};

/** The bench laid out for this many arms (1..4; more stand by). */
export function benchFor(count) {
  var keys = Object.keys(BENCHES.benches).map(Number).sort(function (p, q) { return p - q; });
  var k = Math.max(keys[0], Math.min(keys[keys.length - 1], count || 1));
  while (k > keys[0] && !BENCHES.benches[String(k)]) k--;
  return BENCHES.benches[String(k)];
}

/** The fewest arms that can build an n x n grid, or null if no bench can. */
export function armsNeededFor(n) {
  var keys = Object.keys(BENCHES.benches).map(Number).sort(function (p, q) { return p - q; });
  for (var i = 0; i < keys.length; i++) if (BENCHES.benches[String(keys[i])].max_size >= n) return keys[i];
  return null;
}

export function largestGrid() {
  var best = 0;
  Object.keys(BENCHES.benches).forEach(function (k) { best = Math.max(best, BENCHES.benches[k].max_size); });
  return best;
}

function mm(v) { return Math.round(v * 1000); }
function signed(v) { var r = mm(v); return (r > 0 ? '+' : '') + r; }

/**
 * The bench as instructions a person can follow: what the table must hold and
 * where everything goes. The same numbers the simulator lays its bench out by.
 */
export function benchSheet(count, design) {
  var b = benchFor(count);
  var pitch = BENCHES.pitch_m, tile = BENCHES.tile_size_m;
  var steps = [];
  steps.push('Table: a flat surface at least ' + mm(b.table_m[0]) + ' \u00d7 ' + mm(b.table_m[1]) +
             ' mm. All positions below are from the centre of the board; +y points away from the operator.');
  steps.push('Board: up to ' + b.max_size + ' \u00d7 ' + b.max_size + ' cells on a ' + mm(pitch) +
             ' mm pitch (' + b.board_mm + ' mm square for the largest), centred on the origin. Tiles are ' +
             mm(tile) + ' mm square, 12 mm tall.');
  b.arm_layout.forEach(function (a, i) {
    var m = a.mount, t = a.tray;
    steps.push('Arm ' + (i + 1) + ': turntable axis at (' + signed(m.x) + ', ' + signed(m.y) + ') mm, facing the board (' +
               Math.round(m.yaw_deg) + '\u00b0 from +x). Its tray of ' + (t.cols * t.rows) + ' tiles (' + t.cols + ' \u00d7 ' +
               t.rows + ' on ' + mm(pitch) + ' mm) centred at (' + signed(t.centre[0]) + ', ' + signed(t.centre[1]) + ') mm.');
  });
  steps.push('Start each arm\'s skill server with that mount: --mount-x/--mount-y in metres, --mount-yaw in degrees. ' +
             'Arms may join one at a time, mid-build too; each takes the next slot in the order ' +
             (b.slot_order || []).map(function (k) { return k + 1; }).join(', ') + '.');
  var note = null;
  if (design && design.size) {
    var counts = {}, total = 0;
    (design.cells || []).forEach(function (c) { if (c) { counts[c] = (counts[c] || 0) + 1; total++; } });
    var cap = b.arm_layout.reduce(function (n, a) { return n + a.tray.slots.length; }, 0);
    steps.push('Tiles for this design: ' + total + ' (' + Object.keys(counts).map(function (c) {
      return counts[c] + ' of colour ' + c; }).join(', ') + '). The trays hold ' + cap +
      (total > cap ? '; refill a tray when its arm reports it empty.' : ', enough for the whole design.'));
    if (design.size > b.max_size) {
      var need = armsNeededFor(design.size);
      note = need ? ('A ' + design.size + '\u00d7' + design.size + ' design needs ' + need + ' arms; this bench has ' + count + '.')
                  : ('No SO-101 bench can build ' + design.size + '\u00d7' + design.size + ': the middle of a ' +
                     mm(design.size * pitch) + ' mm board is out of reach from its edges. The largest is ' +
                     largestGrid() + '\u00d7' + largestGrid() + '.');
    }
  }
  // per size: how many arms, joining in slot order, it takes to finish it
  var grids = [];
  for (var n = 2; n <= largestGrid(); n++) {
    var need = null, safe = (b.safe_cells || {})[String(n)];
    if (safe && b.slot_order) {
      var have = {};
      for (var k = 0; k < b.slot_order.length && need === null; k++) {
        safe[b.slot_order[k]].forEach(function (c) { have[c] = true; });
        if (Object.keys(have).length >= n * n) need = k + 1;
      }
    } else if (n <= b.max_size) {
      need = b.arm_layout.length;
    }
    grids.push({ size: n, arms: need });
  }
  return { arms: b.arms, max_size: b.max_size, largest_any_bench: largestGrid(), grids: grids, pitch_m: pitch,
           table_m: b.table_m, board_mm: b.board_mm, layout: b.arm_layout, steps: steps, refusal: note };
}

export function loadWorkcell(env) {
  var raw = env && env.WORKCELL;
  if (!raw) return JSON.parse(JSON.stringify(DEFAULT_WORKCELL));
  try {
    var custom = typeof raw === 'string' ? JSON.parse(raw) : raw;
    var base = JSON.parse(JSON.stringify(DEFAULT_WORKCELL));
    var keys = Object.keys(custom);
    for (var i = 0; i < keys.length; i++) base[keys[i]] = custom[keys[i]];
    return base;
  } catch (e) {
    throw new Error('WORKCELL is not valid JSON: ' + e.message);
  }
}

/**
 * The slots in one arm's staging area, in table coordinates.
 *
 * Staging is per arm: with two arms there is no strip clear of the board that
 * both can reach, so each has its own supply beside it. Slots are laid out on
 * the same pitch as the board, so a tile that fits a cell fits a slot.
 */
export function stagingSlots(wc, arm) {
  // the arm's own tray on its bench
  if (arm && arm.tray && arm.tray.slots) return arm.tray.slots.map(function (p) { return [p[0], p[1]]; });
  var mount = (arm && arm.mount) || arm || { x: 0, y: 0 };
  var s = wc.staging, b = wc.board;
  // mirror the offset to whichever side of the table this arm stands on
  var side = mount.x < 0 ? -1 : 1;
  var cx = mount.x + side * Math.abs(s.offset[0]);
  var cy = mount.y + s.offset[1];
  var cols = Math.max(1, Math.floor(s.width_m / b.pitch_m));
  var rows = Math.max(1, Math.floor(s.depth_m / b.pitch_m));
  var out = [];
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      out.push([
        cx + (c - (cols - 1) / 2) * b.pitch_m,
        cy + (r - (rows - 1) / 2) * b.pitch_m
      ]);
    }
  }
  return out;
}

/** Centre of a board cell, in table coordinates. */
export function cellPosition(wc, index, rows, cols) {
  var r = Math.floor(index / cols), c = index % cols;
  var b = wc.board;
  return [
    b.origin[0] + (c - (cols - 1) / 2) * b.pitch_m,
    b.origin[1] + (r - (rows - 1) / 2) * b.pitch_m
  ];
}

function dist(a, b) {
  var dx = a[0] - b[0], dy = a[1] - b[1];
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Can this arm physically reach that point?
 *
 * Reach is a ring, not a disc: too far out and the arm cannot stretch, too far
 * in and it cannot fold. Checking only the outer radius hands out work the arm
 * will refuse the moment it tries.
 */
export function canReach(wc, arm, point) {
  var mount = arm && arm.mount ? arm.mount : { x: 0, y: 0 };
  var r = dist([mount.x, mount.y], point);
  var outer = (arm && arm.reach_m) || wc.reach_m;
  var inner = (arm && arm.min_reach_m) || wc.min_reach_m || 0;
  if (r > outer || r < inner) return false;
  // and within the shoulder's turn: an arm cannot work behind itself
  if (mount.yaw_deg === undefined || !wc.pan_limit_deg) return true;
  var bearing = Math.atan2(point[1] - mount.y, point[0] - mount.x) * 180 / Math.PI;
  var off = ((bearing - mount.yaw_deg) % 360 + 540) % 360 - 180;
  return Math.abs(off) <= wc.pan_limit_deg;
}

/**
 * The midline between the arms that are currently up: the boundary an arm may
 * not cross without the crossing token. With one arm there is no midline, so it
 * owns the whole table and never needs the token.
 */
export function midline(liveArms) {
  if (liveArms.length < 2) return null;
  var xs = liveArms.map(function (a) { return a.mount ? a.mount.x : 0; }).sort(function (p, q) { return p - q; });
  return (xs[0] + xs[xs.length - 1]) / 2;
}

/** The side of the midline this arm is bolted to: -1 left, +1 right, 0 none. */
export function sideOf(mid, arm) {
  if (mid === null) return 0;
  var x = arm.mount ? arm.mount.x : 0;
  return x < mid ? -1 : 1;
}

/** The side a point lies on. */
export function sideOfPoint(mid, point) {
  if (mid === null) return 0;
  return point[0] < mid ? -1 : 1;
}

/**
 * Does serving this cell require crossing the midline? True when the arm would
 * have to put any part of itself on the other side — that is, when the cell is
 * on the far side, or the tile it must fetch is.
 */
export function needsCrossing(mid, arm, cellPoint, tilePoint) {
  if (mid === null) return false;
  var mine = sideOf(mid, arm);
  if (sideOfPoint(mid, cellPoint) !== mine) return true;
  if (tilePoint && sideOfPoint(mid, tilePoint) !== mine) return true;
  return false;
}
