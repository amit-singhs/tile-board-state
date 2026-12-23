/*
 * Who is where, in three dimensions, so that two arms never touch.
 *
 * Each arm holds a volume: the capsules its links fill. Parked, that is just its
 * pose. Before any move it asks for the volume the move will sweep -- computed
 * by its own skill server along the exact trajectory -- and board-state grants
 * it only if it is clear of every other arm's volume. When the move is over the
 * arm settles back to the volume of the pose it ended in.
 *
 * An arm that goes offline keeps its last volume. A dead arm is still bolted to
 * the bench and still in the way, wherever it stopped.
 *
 * ES5, for Duktape. The maths mirrors so101-ros/so101_skills/space.py.
 */

export var CLEARANCE_M = 0.012;

function dist3(a, b) {
  var dx = a[0] - b[0], dy = a[1] - b[1], dz = a[2] - b[2];
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

/** Shortest distance between segments p1q1 and p2q2 (Ericson, RTCD 5.1.9). */
export function segmentDistance(p1, q1, p2, q2) {
  var d1 = [q1[0] - p1[0], q1[1] - p1[1], q1[2] - p1[2]];
  var d2 = [q2[0] - p2[0], q2[1] - p2[1], q2[2] - p2[2]];
  var r = [p1[0] - p2[0], p1[1] - p2[1], p1[2] - p2[2]];
  var a = d1[0] * d1[0] + d1[1] * d1[1] + d1[2] * d1[2];
  var e = d2[0] * d2[0] + d2[1] * d2[1] + d2[2] * d2[2];
  var f = d2[0] * r[0] + d2[1] * r[1] + d2[2] * r[2];
  var s, t;
  if (a <= 1e-12 && e <= 1e-12) return dist3(p1, p2);
  if (a <= 1e-12) { s = 0; t = clamp01(f / e); }
  else {
    var c = d1[0] * r[0] + d1[1] * r[1] + d1[2] * r[2];
    if (e <= 1e-12) { t = 0; s = clamp01(-c / a); }
    else {
      var b = d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2];
      var den = a * e - b * b;
      s = den > 1e-12 ? clamp01((b * f - c * e) / den) : 0;
      t = (b * s + f) / e;
      if (t < 0) { t = 0; s = clamp01(-c / a); }
      else if (t > 1) { t = 1; s = clamp01((b - c) / a); }
    }
  }
  return dist3([p1[0] + d1[0] * s, p1[1] + d1[1] * s, p1[2] + d1[2] * s],
               [p2[0] + d2[0] * t, p2[1] + d2[1] * t, p2[2] + d2[2] * t]);
}

function box(caps) {
  var b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (var i = 0; i < caps.length; i++) {
    var c = caps[i], r = c[6];
    for (var k = 0; k < 3; k++) {
      var lo = Math.min(c[k], c[k + 3]) - r, hi = Math.max(c[k], c[k + 3]) + r;
      if (lo < b[k]) b[k] = lo;
      if (hi > b[k + 3]) b[k + 3] = hi;
    }
  }
  return b;
}
function boxesApart(a, b, gap) {
  return a[0] - gap > b[3] || b[0] - gap > a[3] || a[1] - gap > b[4] ||
         b[1] - gap > a[4] || a[2] - gap > b[5] || b[2] - gap > a[5];
}

/** Smallest gap between two capsule sets; Infinity when nowhere near. */
export function clearance(capsA, capsB, within) {
  within = within === undefined ? CLEARANCE_M : within;
  if (!capsA || !capsB || !capsA.length || !capsB.length) return Infinity;
  if (boxesApart(box(capsA), box(capsB), within)) return Infinity;
  var best = Infinity;
  for (var i = 0; i < capsA.length; i++) {
    var a = capsA[i], ba = box([a]);
    for (var j = 0; j < capsB.length; j++) {
      var b = capsB[j];
      if (boxesApart(ba, box([b]), within)) continue;
      var g = segmentDistance([a[0], a[1], a[2]], [a[3], a[4], a[5]],
                              [b[0], b[1], b[2]], [b[3], b[4], b[5]]) - a[6] - b[6];
      if (g < best) best = g;
    }
  }
  return best;
}

/** Validate capsules from the wire: [x0,y0,z0,x1,y1,z1,r] numbers, a sane count. */
export function cleanCapsules(caps) {
  if (!caps || !caps.length) return null;
  if (caps.length > 4000) throw new Error('too many capsules in one request (' + caps.length + ')');
  var out = [];
  for (var i = 0; i < caps.length; i++) {
    var c = caps[i];
    if (!c || c.length !== 7) throw new Error('a capsule is [x0,y0,z0,x1,y1,z1,r]');
    for (var k = 0; k < 7; k++) if (typeof c[k] !== 'number' || !isFinite(c[k])) throw new Error('capsule values must be numbers');
    out.push([c[0], c[1], c[2], c[3], c[4], c[5], c[6]]);
  }
  return out;
}

/**
 * Ask for a volume. Granted only if it clears every other arm's current
 * volume by CLEARANCE_M; otherwise says who is in the way.
 */
export function reserve(state, armId, caps, t) {
  var arm = state.arms[armId];
  if (!arm) throw new Error('Unknown arm: ' + armId + '. Register first.');
  var wanted = cleanCapsules(caps);
  if (!wanted) throw new Error('reserve needs the capsules the move will sweep');
  var ids = Object.keys(state.arms);
  for (var i = 0; i < ids.length; i++) {
    if (ids[i] === armId) continue;
    var other = state.arms[ids[i]];
    var g = clearance(wanted, other.space && other.space.capsules);
    if (g < CLEARANCE_M) {
      return { ok: false, blockedBy: ids[i], gap_mm: Math.round(g * 1000),
               reason: 'that move would come within ' + Math.max(0, Math.round(g * 1000)) +
                       ' mm of ' + (other.name || ids[i]) + '; wait for it to move away' };
    }
  }
  arm.space = { kind: 'move', capsules: wanted, at: t };
  state.rev++;
  return { ok: true };
}

/** After a move: the arm now fills only the pose it stopped in. */
export function settle(state, armId, caps, t) {
  var arm = state.arms[armId];
  if (!arm) throw new Error('Unknown arm: ' + armId + '. Register first.');
  var c = cleanCapsules(caps);
  if (!c) throw new Error('settle needs the capsules of the pose the arm is in');
  arm.space = { kind: 'pose', capsules: c, at: t };
  state.rev++;
  return { ok: true };
}

/** The closest any two arms' current volumes come, for the UI and for tests. */
export function closestPair(state) {
  var ids = Object.keys(state.arms), best = null;
  for (var i = 0; i < ids.length; i++) {
    for (var j = i + 1; j < ids.length; j++) {
      var a = state.arms[ids[i]].space, b = state.arms[ids[j]].space;
      var g = clearance(a && a.capsules, b && b.capsules, 1);
      if (g !== Infinity && (best === null || g < best.gap_m)) best = { arms: [ids[i], ids[j]], gap_m: g };
    }
  }
  return best;
}
