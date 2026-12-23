/**
 * Request handling for the board-state mim.
 *
 * mimOE invokes the mim once per HTTP request, so every operation is: load the
 * state from mimOE storage, expire anything whose deadline has passed, apply
 * one change, save. There is no background loop and nothing to start.
 *
 * Routes (relative to the mim base path, e.g. /api/board-state/v1):
 *   GET    /state              The whole board: cells, arms, crossing token
 *   POST   /jobs               Start a build   { size, cells[] }
 *   DELETE /jobs/current       Stop the build
 *   POST   /arms               Register or refresh an arm
 *   POST   /arms/claim         Ask for the next cell  { arm }
 *   POST   /arms/heartbeat     Renew a lease          { arm, lease }
 *   POST   /arms/complete      Tile placed            { arm, lease }
 *   POST   /arms/release       Give the cell back     { arm, lease, reason }
 *   POST   /crossing/take      Take the crossing token  { arm }
 *   POST   /crossing/drop      Give it back             { arm }
 *   GET    /mesh               What link-local discovery sees
 *   GET    /workcell           The bench geometry in use
 *   POST   /mcp                MCP JSON-RPC 2.0 (@mimik/mcp-kit)
 *   GET    /healthcheck        Liveness
 */
import {
  newState, newJob, registerArm, reap, claimNext, renew, complete, release,
  takeCrossingToken, dropCrossingToken, publicState, restock
} from './board.js';
import { loadWorkcell, canReach, benchFor, benchSheet, largestGrid } from './workcell.js';
import { plannedBench, canDoCell } from './board.js';
import { reserve as reserveSpace, settle as settleSpace, closestPair } from './space.js';
import { createMcpServer } from './mcp.js';
import * as discovery from './discovery.js';

var STATE_KEY = 'board-state-v1';
var SERVICE = { name: 'board-state', version: '1.0.0' };
var MAX_SIZE = 32;

function nowSec() { return Date.now() / 1000; }

function opts(env) {
  var lease = parseFloat(env.LEASE_SECONDS);
  var planned = parseInt(env.BENCH_ARMS, 10);
  var offline = parseFloat(env.ARM_OFFLINE_SECONDS);
  return {
    leaseSeconds: isNaN(lease) || lease <= 0 ? 30 : lease,
    offlineAfter: isNaN(offline) || offline <= 0 ? 30 : offline,
    plannedArms: isNaN(planned) || planned < 1 ? 4 : Math.min(4, planned)
  };
}

/* ───────────────────────────── state plumbing ───────────────────────────── */

var chain = Promise.resolve();
/** Serialise changes, so two arms claiming at the same instant cannot both win. */
function serialize(fn) {
  var p = chain.then(fn, fn);
  chain = p.then(function () {}, function () {});
  return p;
}

function load(context) {
  var workcell = loadWorkcell(context.env || {});
  workcell.planned_arms = opts(context.env || {}).plannedArms;
  return Promise.resolve(context.storage.getItem(STATE_KEY)).then(function (raw) {
    if (raw) {
      try {
        var s = JSON.parse(raw);
        if (s && s.schema === 1) {
          // Bench geometry is deployment configuration, not state. Always take
          // the current one, or redeploying with a new board or staging layout
          // would silently keep the old numbers.
          s.workcell = workcell;
          return s;
        }
      } catch (e) { /* fall through and start clean */ }
    }
    return newState(workcell);
  });
}

function save(context, state) {
  return Promise.resolve(context.storage.setItem(STATE_KEY, JSON.stringify(state)));
}

/** Load, expire what is overdue, run one operation, save if anything changed. */
function withState(context, fn) {
  return serialize(function () {
    return load(context).then(function (state) {
      var t = nowSec(), rev0 = state.rev;
      reap(state, t);
      var out, error = null;
      try { out = fn(state, t); } catch (e) { error = e; }
      var write = state.rev !== rev0 ? save(context, state) : Promise.resolve();
      return write.then(function () {
        if (error) throw error;
        return out;
      });
    });
  });
}

/* ───────────────────────────── operations ───────────────────────────── */

/** One object with every operation, shared by the HTTP routes and the MCP tools. */
/** Cells of a job no arm could ever do on this bench, present or yet to join. */
function unreachableCells(s, job) {
  var bench = plannedBench(s.workcell);
  var safe = (bench.safe_cells || {})[String(job.size)];
  var out = [];
  for (var i = 0; i < job.cells.length; i++) {
    if (!job.cells[i].colour) continue;
    var ok = false;
    for (var k = 0; k < bench.arm_layout.length && !ok; k++) {
      var arm = null;
      Object.keys(s.arms).forEach(function (id) { if (s.arms[id].bench_slot === k) arm = s.arms[id]; });
      if (arm) ok = canDoCell(s.workcell, job, arm, i);
      else ok = safe ? safe[k].indexOf(i) >= 0 : canReach(s.workcell, { mount: bench.arm_layout[k].mount }, job.cells[i].at);
    }
    if (!ok) out.push(i);
  }
  return out;
}

function operations(context) {
  var o = opts(context.env || {});
  return {
    state: function () {
      return withState(context, function (s, t) { return publicState(s, t, o); });
    },
    startJob: function (design) {
      return withState(context, function (s, t) {
        // First the bench: an n x n board fits a bench of k arms or it does not,
        // and the reason is the arm's reach, which no software changes.
        var count = s.workcell.planned_arms || 4;
        var sheet = benchSheet(count, design);
        if (design.size > sheet.max_size) {
          var e = new Error(sheet.refusal + ' This bench builds grids up to ' + sheet.max_size + '\u00d7' + sheet.max_size + '.');
          e.refused = true; e.bench = sheet;
          throw e;
        }
        var job = newJob(s.workcell, design, t);
        // Refuse a design this bench cannot build, up front and in words, rather
        // than accepting it and leaving the arms to fail at it one tile at a time.
        var out = unreachableCells(s, job);
        if (out.length) {
          var n = design.size;
          throw new Error(out.length + ' of the ' + job.total + ' tiles in this ' + n + '\u00d7' + n +
            ' design fall outside every arm\'s reach on this bench, so it cannot be built here. ' +
            'Check that every arm stands where the bench sheet says (GET /bench).');
        }
        s.job = job;
        restock(s, s.job);               // lay out the loose tiles for every arm
        s.crossing = null;
        s.rev++;
        return { ok: true, id: s.job.id, total: s.job.total, size: s.job.size };
      });
    },
    stopJob: function () {
      return withState(context, function (s) {
        s.job = null; s.crossing = null; s.rev++;
        return { ok: true };
      });
    },
    reserveSpace: function (armId, caps) {
      return withState(context, function (s, t) { return reserveSpace(s, armId, caps, t); });
    },
    settleSpace: function (armId, caps) {
      return withState(context, function (s, t) { return settleSpace(s, armId, caps, t); });
    },
    registerArm: function (info) {
      return withState(context, function (s, t) { return registerArm(s, info, t); });
    },
    claim: function (armId) {
      return withState(context, function (s, t) {
        var r = claimNext(s, armId, t, o);
        return r || { cell: null, reason: 'No cell available for this arm right now.' };
      });
    },
    renew: function (armId, token) {
      return withState(context, function (s, t) { return renew(s, armId, token, t, o); });
    },
    complete: function (armId, token) {
      return withState(context, function (s, t) { return complete(s, armId, token, t); });
    },
    release: function (armId, token, reason, failed) {
      return withState(context, function (s, t) { return release(s, armId, token, t, reason, failed); });
    },
    takeCrossing: function (armId) {
      return withState(context, function (s, t) { return takeCrossingToken(s, armId, t, o); });
    },
    dropCrossing: function (armId) {
      return withState(context, function (s) { return dropCrossingToken(s, armId); });
    },
    bench: function (size) {
      return withState(context, function (s) {
        var count = s.workcell.planned_arms || 4;
        var out = benchSheet(count, size ? { size: size, cells: [] } : null);
        out.arms_on_bench = Object.keys(s.arms).map(function (k) {
          var a = s.arms[k];
          return { id: a.id, slot: a.bench_slot, fixed: !!a.fixed, standby: !!a.standby,
                   off_bench_mm: a.off_bench_mm || 0, mount: a.mount };
        });
        return out;
      });
    },
    workcell: function () {
      return withState(context, function (s) { return s.workcell; });
    },
    mesh: function () {
      return Promise.all([
        discovery.self(context).then(null, function (e) { return { error: e.message }; }),
        discovery.findArmAgents(context),
        discovery.nodes(context, 'linkLocal').then(function (n) { return n.length; }, function () { return 0; })
      ]).then(function (r) {
        return { self: r[0], armAgents: r[1], nodesSeen: r[2], discovery: 'linkLocal' };
      });
    }
  };
}

/* ───────────────────────────── http ───────────────────────────── */

function send(res, status, body) {
  res.statusCode = status;
  if (res.setHeader) {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  }
  if (body === undefined || body === null) { res.end(''); return; }
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function routeOf(url) {
  var path = String(url || '/').split('?')[0];
  path = path.replace(/^.*\/board-state\/v1/, '');
  if (path.length > 1 && path.charAt(path.length - 1) === '/') path = path.slice(0, -1);
  return path || '/';
}

function bodyJson(req) {
  var b = req.body;
  if (b === undefined || b === null || b === '') return {};
  if (typeof b !== 'string') return b;
  try { return JSON.parse(b); } catch (e) { return {}; }
}

/** A design must be well formed before it becomes a job the arms will act on. */
function validateDesign(d) {
  if (!d || typeof d !== 'object') throw new Error('Send a JSON body: { size, cells }.');
  var size = parseInt(d.size, 10);
  if (isNaN(size) || size < 2 || size > MAX_SIZE) throw new Error('size must be between 2 and ' + MAX_SIZE + '.');
  if (!Array.isArray(d.cells)) throw new Error('cells must be an array.');
  if (d.cells.length !== size * size) throw new Error('cells must hold exactly ' + (size * size) + ' entries for a ' + size + 'x' + size + ' grid.');
  var cells = [], used = 0;
  for (var i = 0; i < d.cells.length; i++) {
    var v = parseInt(d.cells[i], 10);
    if (isNaN(v) || v < 0 || v > 9) throw new Error('cell ' + i + ' is not a palette id between 0 and 9.');
    if (v) used++;
    cells.push(v);
  }
  if (!used) throw new Error('The design is empty. Paint at least one tile.');
  return { size: size, cells: cells };
}

var mcpServer = null;
function handleMcp(api, req, res) {
  var msg;
  try { msg = JSON.parse(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {})); }
  catch (e) {
    send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return Promise.resolve();
  }
  if (!mcpServer) mcpServer = createMcpServer(api);
  var messages = Array.isArray(msg) ? msg : [msg];
  var results = [], p = Promise.resolve();
  messages.forEach(function (m) {
    p = p.then(function () {
      if (m && m.method === 'ping' && m.id !== undefined) { results.push({ jsonrpc: '2.0', id: m.id, result: {} }); return; }
      if (m && m.method && m.method.indexOf('notifications/') === 0) return;
      return mcpServer.handleMcpRequest(m).then(function (r) { if (r) results.push(r); });
    });
  });
  return p.then(function () {
    if (!results.length) { send(res, 202, null); return; }
    send(res, 200, Array.isArray(msg) ? results : results[0]);
  }, function (err) {
    send(res, 500, { jsonrpc: '2.0', id: messages[0] && messages[0].id, error: { code: -32603, message: 'Internal error', data: String(err && err.message) } });
  });
}

export function handle(context, req, res) {
  var method = String(req.method || 'GET').toUpperCase();
  var route = routeOf(req.url);
  var api = operations(context);
  var body = method === 'POST' ? bodyJson(req) : {};
  var p;

  var ok = function (promise, status) {
    return promise.then(
      function (r) { send(res, status || 200, r); },
      function (e) {
        var body = { error: e && e.message ? e.message : String(e) };
        if (e && e.bench) body.bench = e.bench;          // what this bench can do, and what it would take
        send(res, 400, body);
      }
    );
  };

  try {
    if (method === 'OPTIONS') { send(res, 204, null); return Promise.resolve(); }

    if (route === '/state' && method === 'GET') p = ok(api.state());
    else if (route === '/jobs' && method === 'POST') {
      var design;
      try { design = validateDesign(body); }
      catch (e) { send(res, 400, { error: e.message }); return Promise.resolve(); }
      p = ok(api.startJob(design), 202);
    }
    else if ((route === '/jobs/current' || route === '/jobs') && method === 'DELETE') p = ok(api.stopJob());
    else if (route === '/arms' && method === 'POST') p = ok(api.registerArm(body));
    else if (route === '/arms/claim' && method === 'POST') p = ok(api.claim(body.arm));
    else if (route === '/arms/heartbeat' && method === 'POST') p = ok(api.renew(body.arm, body.lease));
    else if (route === '/arms/complete' && method === 'POST') p = ok(api.complete(body.arm, body.lease));
    else if (route === '/arms/release' && method === 'POST') p = ok(api.release(body.arm, body.lease, body.reason, body.failed));
    else if (route === '/space/reserve' && method === 'POST') p = ok(api.reserveSpace(body.arm, body.capsules));
    else if (route === '/space/settle' && method === 'POST') p = ok(api.settleSpace(body.arm, body.capsules));
    else if (route === '/crossing/take' && method === 'POST') p = ok(api.takeCrossing(body.arm));
    else if (route === '/crossing/drop' && method === 'POST') p = ok(api.dropCrossing(body.arm));
    else if (route === '/mesh' && method === 'GET') p = ok(api.mesh());
    else if (route === '/workcell' && method === 'GET') p = ok(api.workcell());
    else if (route === '/bench' && method === 'GET') {
      var q = /[?&]size=(\d+)/.exec(req.url || '');
      p = ok(api.bench(q ? parseInt(q[1], 10) : null));
    }
    else if (route === '/mcp' && method === 'POST') p = handleMcp(api, req, res);
    else if (route === '/mcp') { send(res, 405, { error: 'Use POST for MCP JSON-RPC requests.' }); p = Promise.resolve(); }
    else if (route === '/healthcheck') {
      p = ok(api.state().then(function (s) {
        return {
          status: 'ok', service: SERVICE.name, version: SERVICE.version,
          job: s.job ? { placed: s.job.placed, total: s.job.total, done: s.job.done } : null,
          arms: s.arms.length,
          info: (context && context.info) || null
        };
      }));
    }
    else if (route === '/' && method === 'GET') {
      send(res, 200, {
        service: 'board-state — the shared world for the tile canvas: board, tiles, leases',
        mcp: { endpoint: 'POST ./mcp', tools: ['look', 'register_arm', 'claim_next', 'heartbeat', 'complete', 'release', 'take_crossing_token', 'drop_crossing_token', 'mesh'] },
        endpoints: ['GET ./state', 'POST ./jobs', 'DELETE ./jobs/current', 'POST ./arms',
          'POST ./arms/claim', 'POST ./arms/heartbeat', 'POST ./arms/complete', 'POST ./arms/release',
          'POST ./crossing/take', 'POST ./crossing/drop', 'GET ./mesh', 'GET ./workcell', 'GET ./healthcheck']
      });
      p = Promise.resolve();
    }
    else { send(res, 404, { code: 404, message: 'Not Found: ' + method + ' ' + route }); p = Promise.resolve(); }
  } catch (e) {
    send(res, 500, { error: e && e.message ? e.message : String(e) });
    p = Promise.resolve();
  }

  return p.then(null, function (e) {
    try { send(res, 500, { error: e && e.message ? e.message : String(e) }); } catch (x) { /* already sent */ }
  });
}
