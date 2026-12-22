/**
 * Finding the other pieces of the system, through mimOE's Insight API.
 *
 * Insight (minsight) ships pre-deployed with the mesh-foundation addon, so
 * there is nothing to install. Link-local discovery needs no JWT and no cloud:
 * nodes on the same network elect a supernode, register their services with it,
 * and query it to find each other. The supernode is a registry only — it does
 * not relay traffic — so once a node is found, calls go straight to it.
 *
 *   GET http://localhost:8083/mimik-mesh/insight/v1/nodes?type=linkLocal
 *   GET http://localhost:8083/mimik-mesh/insight/v1/info?types=self
 *
 * A node's `services[]` entries carry `serviceType`, which is the mim image
 * name. That is how a board-state or an arm agent is recognised: by what it
 * runs, not by an address someone typed into a config file.
 */

var INSIGHT = '/mimik-mesh/insight/v1';

function base(context) {
  var port = (context.info && context.info.httpPort) || 8083;
  return 'http://127.0.0.1:' + port + INSIGHT;
}

function apiKey(context) {
  return ((context.env && context.env.INSIGHT_API_KEY) || '1234');
}

/** mimOE's HTTP client is callback-based; one call, one promise. */
function get(context, url) {
  return new Promise(function (resolve, reject) {
    context.http.request({
      url: url,
      type: 'GET',
      headers: { Authorization: 'Bearer ' + apiKey(context), Accept: 'application/json' },
      success: function (r) {
        try { resolve(r && r.data ? JSON.parse(r.data) : null); }
        catch (e) { reject(new Error('Insight returned something that is not JSON.')); }
      },
      error: function (e) {
        reject(new Error('Insight is not answering: ' + ((e && (e.message || e.content)) || 'unknown')));
      }
    });
  });
}

/** The address a node can be called on. Prefers its local address. */
function addressOf(node) {
  var addrs = (node && node.addresses) || [];
  var local = null, any = null;
  for (var i = 0; i < addrs.length; i++) {
    var href = addrs[i] && addrs[i].url && addrs[i].url.href;
    if (!href) continue;
    if (!any) any = href;
    if (addrs[i].type === 'local') { local = href; break; }
  }
  return (local || any || '').replace(/\/+$/, '');
}

/** This node's own identity, for registering an arm or labelling a board. */
export function self(context) {
  return get(context, base(context) + '/info?types=self').then(function (r) {
    return (r && r.data && r.data.self) || null;
  });
}

/** Every node on the local network, as Insight reports them. */
export function nodes(context, type) {
  return get(context, base(context) + '/nodes?type=' + (type || 'linkLocal')).then(function (r) {
    return (r && r.data) || [];
  });
}

/**
 * Nodes running a given mim, with the base URL of that mim on each.
 * `serviceType` is the mim image name, e.g. "arm-agent-v1".
 *
 * @returns [{ nodeId, nodeName, os, origin, baseUrl, version, status }]
 */
export function findService(context, serviceType, basePath, type) {
  return nodes(context, type).then(function (list) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var node = list[i];
      var services = node.services || [];
      for (var j = 0; j < services.length; j++) {
        var s = services[j];
        if (!s || s.serviceType !== serviceType) continue;
        if (s.status && s.status !== 'running') continue;
        var origin = addressOf(node);
        if (!origin) continue;
        out.push({
          nodeId: node.id,
          nodeName: node.name,
          os: node.os,
          origin: origin,
          baseUrl: origin + basePath,
          version: s.version || null,
          status: s.status || 'running'
        });
        break;
      }
    }
    return out;
  });
}

/**
 * Where board-state lives. Order of preference:
 *   1. BOARD_STATE_URL, when someone has pinned it deliberately
 *   2. whatever link-local discovery finds
 * Returns null when neither answers, so the caller can say so plainly.
 */
export function findBoardState(context) {
  var env = context.env || {};
  if (env.BOARD_STATE_URL) {
    return Promise.resolve({ baseUrl: String(env.BOARD_STATE_URL).replace(/\/+$/, ''), nodeName: 'configured', pinned: true });
  }
  return findService(context, 'board-state-v1', '/board-state/v1')
    .then(function (hits) { return hits.length ? hits[0] : null; }, function () { return null; });
}

/** Every arm agent on the mesh. The roster, without anyone configuring it. */
export function findArmAgents(context) {
  return findService(context, 'arm-agent-v1', '/arm-agent/v1')
    .then(null, function () { return []; });
}
