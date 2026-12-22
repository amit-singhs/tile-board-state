# board-state

The shared world for the robot tile canvas, as a **mimik mimOE** mim.

It owns the board, the tiles, and who is allowed to touch what. The UI sends a design
here; the robot arms ask here for work. It is the single source of truth, so nothing is
mirrored between machines and nothing can drift.

---

## 1. What it does

Three jobs, and nothing else:

1. **Holds the board.** One cell per square: what colour it needs, and whether it is
   waiting, being worked on, or done.
2. **Hands out work under a lease.** An arm asks for a cell and gets it reserved for a
   short time. It renews while it works. Stop renewing and the cell goes back into the
   pool for someone else. That one clock covers every failure — a crashed arm, a dropped
   network, a jammed motor, a pulled plug — with no health checks anywhere.
3. **Keeps the arms out of each other's space.** There is exactly one *crossing token*.
   An arm must hold it to put any part of itself past the midline between the arms, so
   two arms can never occupy the same space. That is exclusion by construction, not
   collision detection — which matters on hardware with no force sensing worth trusting.

It does **not** move robots, plan paths, or talk to ROS. Arm agents do that.

```
canvas-ui  ──POST /jobs──►  board-state  ◄──claim / heartbeat / complete──  arm agents
                                 │                                               │
                             the board                                     ROS + MoveIt
```

---

## 2. Run it on your machine (1 minute)

Needs **Node.js 18+**.

```bash
cd tile-board-state
npm install        # first time only
npm start          # http://localhost:8096/api/board-state/v1
```

Options: `--port 8096`, `--lease 30`, `--offline 20`, `--fresh` (clear saved state).

Try it:

```bash
B=http://localhost:8096/api/board-state/v1

# two arms announce themselves
curl -s -X POST $B/arms -H 'content-type: application/json' \
  -d '{"id":"arm-a","name":"Arm A","mount":{"x":-0.085,"y":0},"reach_m":0.4}'
curl -s -X POST $B/arms -H 'content-type: application/json' \
  -d '{"id":"arm-b","name":"Arm B","mount":{"x":0.085,"y":0},"reach_m":0.4}'

# a 4x4 design
curl -s -X POST $B/jobs -H 'content-type: application/json' \
  -d '{"size":4,"cells":[1,1,1,1, 1,0,0,1, 1,0,0,1, 1,1,1,1]}'

# an arm takes a cell, then finishes it
curl -s -X POST $B/arms/claim -H 'content-type: application/json' -d '{"arm":"arm-a"}'
curl -s -X POST $B/arms/complete -H 'content-type: application/json' \
  -d '{"arm":"arm-a","lease":"<lease from the claim>"}'

curl -s $B/state
```

### With the UI

```bash
# terminal 1
cd tile-board-state && npm start

# terminal 2
cd ../tile-canvas-ui
BOARD_STATE_URL=http://localhost:8096/api/board-state/v1 npm start
```

The UI header switches from **Demo mode** to **Mesh**. On mimOE you don't set that
variable at all — see [Discovery](#5-discovery).

---

## 3. Build the mim image and deploy it

This is the part that puts it on a device.

### Step 1 — install mimOE (once per machine)

```bash
curl -L https://raw.githubusercontent.com/mimik-mimOE/mimOE-SE/main/install-mimOE-ai.sh | bash
```

mimOE then answers on `http://localhost:8083`. If it asks for an MCM API key
(mimOE Studio → Settings), save it once:

```bash
mkdir -p ~/.mimoe && echo 'MCM_API_KEY=<your key>' >> ~/.mimoe/mimoe-api-key.env
```

### Step 2 — build the image

```bash
npm run mim:build
```

Two things happen:

1. **webpack + babel** compile `mim/src/` into a single **ES5** bundle at
   `mim/build/index.js`. ES5 because mimOE runs JavaScript in Duktape — no arrow
   functions, no native `Promise`, which is why `core-js` polyfills are bundled in.
2. **`@mimik/edge-ms-packager`** wraps that bundle into a mimOE image:

```
mim/deploy/board-state-v1-1.0.0.tar
```

The image name and entry point come from `mim/config/default.yml`.

### Step 3 — deploy it

```bash
npm run mim:deploy                  # upload the image, start the mim
npm run mim:deploy -- --redeploy    # replace a running one
```

That script calls the mimOE MCM API: `POST /mcm/v1/images` to upload, then
`POST /mcm/v1/mims` to start it with the settings in `mim/config/start.json`.

Override settings at deploy time:

```bash
LEASE_SECONDS=20 ARM_OFFLINE_SECONDS=15 npm run mim:deploy -- --redeploy
```

### Step 4 — check it

```bash
curl -s http://localhost:8083/api/board-state/v1/healthcheck
curl -s http://localhost:8083/api/board-state/v1/state
```

> **Nothing to start.** mims are serverless: mimOE runs the code per request. Once the
> deploy succeeds the URL answers, nothing is left running, and nothing needs restarting
> after a reboot.

### Where to deploy it

**Any one node — and that is the point.** Nothing else is configured to know which one;
the UI and the arm agents find it by discovery. Move it to another machine and nothing
else changes.

It must be **exactly one instance**: it is the authority, and two would mean two truths.
That also makes it the one piece whose loss stops a build — worth saying out loud rather
than hiding.

---

## 4. The API

Relative to the mim base path (`/api/board-state/v1`).

| Route | Does |
|---|---|
| `GET /state` | The whole board: cells, arms, crossing token, midline |
| `POST /jobs` | Start a build: `{ size, cells[] }` |
| `DELETE /jobs/current` | Stop the build |
| `POST /arms` | Register or refresh an arm (also counts as a heartbeat) |
| `POST /arms/claim` | `{ arm }` → the next cell for that arm, with a lease |
| `POST /arms/heartbeat` | `{ arm, lease }` → push the deadline out |
| `POST /arms/complete` | `{ arm, lease }` → tile placed and verified |
| `POST /arms/release` | `{ arm, lease, reason }` → give the cell back |
| `POST /crossing/take` | `{ arm }` → take the crossing token |
| `POST /crossing/drop` | `{ arm }` → give it back |
| `GET /mesh` | What link-local discovery can see |
| `GET /workcell` | The bench geometry in use |
| `POST /mcp` | MCP JSON-RPC 2.0, same operations |
| `GET /healthcheck` | Liveness |

### A claim looks like this

```jsonc
{
  "cell": 21, "row": 2, "col": 5,
  "colour": 1,
  "at": [0.041, 0.166],      // table metres, for the arm to plan toward
  "crossing": false,          // true means take the crossing token first
  "lease": "arm-a-m9x1k-4f2",
  "expiresAt": 1766500000.4
}
```

`cell: null` is a normal answer — it means there is nothing for this arm right now, so
ask again shortly. It is not an error.

### The loop an arm agent runs

```
register  →  claim  →  (take crossing token, if the claim says so)
          →  pick and place via ROS, heartbeat while you work
          →  complete   (or release, if the grip failed)
          →  drop the token, back to claim
```

### MCP

The same operations as MCP tools, built with `@mimik/mcp-kit`:
`look`, `register_arm`, `claim_next`, `heartbeat`, `complete`, `release`,
`take_crossing_token`, `drop_crossing_token`, `mesh`.

```bash
curl -s -X POST http://localhost:8096/api/board-state/v1/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Point MCP Inspector at it (Streamable HTTP), or list it in an agent-kit agent's
`mcpEndpoints`.

---

## 5. Discovery

On mimOE, nothing is configured with a URL. `mim/src/discovery.js` asks the **Insight
API**, which ships pre-deployed with the mesh-foundation addon:

```
GET http://localhost:8083/mimik-mesh/insight/v1/nodes?type=linkLocal
Authorization: Bearer <INSIGHT_API_KEY>
```

Every node comes back with its addresses and a `services[]` list, where `serviceType` is
the mim image name. So board-state is found by looking for `board-state-v1`, and arm
agents by `arm-agent-v1` — **by what a node runs, not by an address someone typed**.

Three things that follow:

- **Link-local needs no JWT and no cloud.** The API key alone is enough, so the whole
  demo runs offline.
- Nodes elect a supernode automatically. It is a registry only and does not relay
  traffic, so after discovery the calls go **direct, node to node**.
- If the supernode goes offline the remaining nodes elect a new one, so discovery
  survives a machine dying.

**Limit:** link-local covers one subnet. Put the AMD boxes on one LAN. Spanning networks
needs account-based discovery and a stored JWT.

---

## 6. Configuration

| Variable | Default | Meaning |
|---|---|---|
| `LEASE_SECONDS` | `30` | How long a cell stays reserved without a heartbeat |
| `ARM_OFFLINE_SECONDS` | `20` | Mark an arm down after this much silence |
| `INSIGHT_API_KEY` | `1234` | Insight API key from the addon `.ini` |
| `WORKCELL` | built in | Bench geometry as JSON (see below) |

Set the lease comfortably longer than one pick-and-place takes. A pick is a few seconds,
so 30 s with heartbeats every 5 s leaves plenty of room.

### The workcell

`mim/src/workcell.js` holds the physical facts both deliverables must agree on: board
origin and pitch, tile size, staging area, default mount poses, reach and travel height.
All metres, in the table frame.

These numbers come from the SO-101's reach and gripper, so **confirm them against the
URDF** before building a real bench. Override the whole object at deploy time:

```bash
WORKCELL='{"reach_m":0.42,"board":{"origin":[-0.09,0.14],"pitch_m":0.028,"tile_size_m":0.024}}' \
  npm run mim:deploy -- --redeploy
```

---

## 7. What's in the box

```
tile-board-state/
├── mim/
│   ├── src/
│   │   ├── app.js         Routes: HTTP + MCP
│   │   ├── board.js       Cells, leases, crossing token. Pure functions over state
│   │   ├── workcell.js    Bench geometry: cell positions, reach, sides, midline
│   │   ├── discovery.js   Insight API client (link-local)
│   │   ├── mcp.js         MCP tools, via @mimik/mcp-kit
│   │   └── index.js       mimOE entry: mimikModule.exports
│   ├── config/            default.yml (packaging), start.json (deploy settings)
│   └── scripts/deploy.sh  MCM API: upload image, start mim
├── dev-server/            Local runtime with a mimOE-compatible context
└── test/                  12 tests, run the way mimOE calls the mim
```

Every operation is: load state from mimOE storage → expire what is overdue → apply one
change → save. No background loop, because a mim is invoked per request. Changes are
serialised, so two arms claiming at the same instant cannot both win.

```bash
npm test     # 12 tests, ~3 s
```

They cover lease expiry, heartbeats holding a cell, no double-assignment, a dead arm's
work being finished by the survivor, crossing-token exclusion, and the MCP surface.

---

## 8. Troubleshooting

- **`That lease is no longer yours`** — the lease expired while the arm was working.
  Heartbeat more often, or raise `LEASE_SECONDS`.
- **`claim` keeps returning `cell: null`** — nothing is reachable for that arm. Check its
  `mount` and `reach_m` against the board origin in `GET /workcell`; a mount pose far
  from the board puts every cell out of reach.
- **An arm shows as `down` but is running** — it has not called `POST /arms` or
  `/arms/heartbeat` within `ARM_OFFLINE_SECONDS`.
- **`take_crossing_token` always refused** — another arm holds it and is renewing. If
  that arm is dead, the token clears by itself once its lease expires.
- **`GET /mesh` is empty locally** — Insight only exists on mimOE. Expected off-device.
- **`npm run mim:deploy` says the MCM API is unreachable** — mimOE is not running, or
  `MCM_API_KEY` is not set. See step 1.

## License

MIT
