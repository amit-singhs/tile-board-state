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

export var DEFAULT_WORKCELL = {
  description: 'SO-101 bench: arms bolted to the back edge, shared board, shared staging',

  // The target grid. rows/cols are overridden per job by the design that is sent.
  board: {
    origin: [-0.09, 0.14],   // middle of cell (0,0)
    pitch_m: 0.026,          // centre-to-centre spacing
    tile_size_m: 0.022
  },

  // Where the loose tiles start out, in front of the board.
  staging: {
    centre: [0.0, 0.30],
    width_m: 0.26,
    depth_m: 0.12
  },

  // Arms register their own mount pose, but these are the defaults for a
  // two-arm bench, and the fallback when an arm reports no pose.
  default_mounts: [
    { x: -0.085, y: 0.0, yaw_deg: 0 },
    { x: 0.085, y: 0.0, yaw_deg: 0 }
  ],

  reach_m: 0.40,             // SO-101 working radius; confirm against the URDF
  travel_height_m: 0.12      // every transit happens in this one plane
};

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

/** Can this arm physically reach that point? */
export function canReach(wc, arm, point) {
  var mount = arm && arm.mount ? arm.mount : { x: 0, y: 0 };
  return dist([mount.x, mount.y], point) <= (arm && arm.reach_m ? arm.reach_m : wc.reach_m);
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
