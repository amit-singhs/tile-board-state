/**
 * The MCP tool surface, built with mimik's @mimik/mcp-kit.
 *
 * Arm agents can drive board-state over plain HTTP or over MCP; this makes the
 * same operations available to anything that speaks MCP, including an
 * agent-kit agent that lists this endpoint in its mcpEndpoints.
 *
 * Schemas are given as plain JSON Schema rather than the zod-like helpers, so
 * optional parameters, enums and defaults survive into the tool list the model
 * sees.
 */
import { McpServer } from '@mimik/mcp-kit';

export var SERVER_INFO = { name: 'board-state', version: '1.0.0' };

var S = function (type, description, optional) {
  return { type: type, description: description, optional: !!optional };
};

export var TOOLS = {
  look: {
    description: 'The whole board: every cell, its colour and status, plus the arms on the mesh and who holds the crossing token.',
    params: {},
    call: function (api, a) { return api.state(); }
  },
  register_arm: {
    description: 'Announce an arm to the board. Call it on start-up and whenever the arm comes back. Mount pose decides which cells it is offered.',
    params: {
      id: S('string', 'Stable id of this arm, e.g. "arm-a".'),
      name: S('string', 'Human-readable name.', true),
      colour: S('string', 'Hex colour used for this arm in the UI.', true),
      mount_x: S('number', 'Mount x in table metres.', true),
      mount_y: S('number', 'Mount y in table metres.', true),
      reach_m: S('number', 'Working radius in metres.', true)
    },
    call: function (api, a) {
      return api.registerArm({
        id: a.id, name: a.name, colour: a.colour,
        mount: { x: a.mount_x || 0, y: a.mount_y || 0, yaw_deg: 0 },
        reach_m: a.reach_m
      });
    }
  },
  claim_next: {
    description: 'Ask for the next cell this arm should fill. Returns the cell, its colour, where it is, whether it needs the crossing token, and a lease you must renew while you work. Returns nothing when there is no work for this arm right now.',
    params: { arm: S('string', 'The arm id.') },
    call: function (api, a) { return api.claim(a.arm); }
  },
  heartbeat: {
    description: 'Renew the lease on the cell you hold. Stop doing this and the cell goes back into the pool for another arm.',
    params: { arm: S('string', 'The arm id.'), lease: S('string', 'The lease token from claim_next.') },
    call: function (api, a) { return api.renew(a.arm, a.lease); }
  },
  complete: {
    description: 'The tile is placed and verified. Marks the cell done and releases the crossing token if this arm held it.',
    params: { arm: S('string', 'The arm id.'), lease: S('string', 'The lease token.') },
    call: function (api, a) { return api.complete(a.arm, a.lease); }
  },
  release: {
    description: 'Give the cell back without completing it, for example after a failed grip. It becomes available to every arm again.',
    params: { arm: S('string', 'The arm id.'), lease: S('string', 'The lease token.'), reason: S('string', 'What went wrong.', true) },
    call: function (api, a) { return api.release(a.arm, a.lease, a.reason); }
  },
  take_crossing_token: {
    description: 'Take the single token that permits putting any part of the arm past the midline. Only one arm may hold it, which is what keeps two arms out of the same space.',
    params: { arm: S('string', 'The arm id.') },
    call: function (api, a) { return api.takeCrossing(a.arm); }
  },
  drop_crossing_token: {
    description: 'Give the crossing token back, once fully returned to your own side.',
    params: { arm: S('string', 'The arm id.') },
    call: function (api, a) { return api.dropCrossing(a.arm); }
  },
  mesh: {
    description: 'What mimOE link-local discovery can see right now: this node, and the arm agents found on the local network.',
    params: {},
    call: function (api) { return api.mesh(); }
  }
};

function jsonSchemaFor(params) {
  var schema = { type: 'object', properties: {}, required: [] };
  var keys = Object.keys(params || {});
  for (var i = 0; i < keys.length; i++) {
    var spec = params[keys[i]];
    schema.properties[keys[i]] = { type: spec.type, description: spec.description };
    if (!spec.optional) schema.required.push(keys[i]);
  }
  return schema;
}

/** @param api the operations object built in app.js, already bound to a context */
export function createMcpServer(api) {
  var server = new McpServer(SERVER_INFO);
  Object.keys(TOOLS).forEach(function (name) {
    var tool = TOOLS[name];
    server.tool(name, tool.description, jsonSchemaFor(tool.params), function (args) {
      return Promise.resolve()
        .then(function () { return tool.call(api, args || {}); })
        .then(function (result) {
          return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        }, function (err) {
          return { content: [{ type: 'text', text: 'Error: ' + (err && err.message ? err.message : String(err)) }], isError: true };
        });
    });
  });
  return server;
}
