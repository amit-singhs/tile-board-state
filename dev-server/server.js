/**
 * Local runtime for the board-state mim.
 *
 * Runs the code that ships to mimOE inside a mimOE-compatible context, so you
 * can develop and test without installing mimOE. Insight discovery is not
 * available here, so /mesh reports that plainly instead of pretending.
 *
 *   node dev-server/server.js [--port 8096] [--lease 30] [--fresh]
 */
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createContext, invokeMim, loadMimHandler } from './mimoe-context.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API_PREFIX = '/api/board-state/v1';

function parseArgs(argv) {
  const o = { port: 8096, fresh: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') o.port = parseInt(argv[++i], 10);
    else if (a === '--lease') o.lease = argv[++i];
    else if (a === '--offline') o.offline = argv[++i];
    else if (a === '--fresh') o.fresh = true;
  }
  return o;
}

const opts = parseArgs(process.argv.slice(2));
const storageFile = path.join(root, '.data', `board-${opts.port}.json`);
if (opts.fresh) {
  // start from nothing; where a file cannot be deleted, empty it instead
  try { fs.unlinkSync(storageFile); } catch {
    try { if (fs.existsSync(storageFile)) fs.writeFileSync(storageFile, '{}'); } catch { /* nothing to clear */ }
  }
}

const context = createContext({
  env: {
    INSIGHT_API_KEY: process.env.INSIGHT_API_KEY || '1234',
    LEASE_SECONDS: opts.lease || process.env.LEASE_SECONDS || '30',
    ARM_OFFLINE_SECONDS: opts.offline || process.env.ARM_OFFLINE_SECONDS || '30',
    WORKCELL: process.env.WORKCELL || '',
  },
  storageFile,
  httpPort: opts.port,
});

const handler = await loadMimHandler(pathToFileURL(path.join(root, 'mim', 'src', 'index.js')).href);

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks).toString('utf8');

  let url = req.url;
  if (!url.startsWith(API_PREFIX)) url = API_PREFIX + (url === '/' ? '' : url);

  const out = await invokeMim(handler, context, { method: req.method, url, headers: req.headers, body });
  res.writeHead(out.status, out.headers);
  res.end(out.body);
});

server.listen(opts.port, () => {
  const base = `http://localhost:${opts.port}`;
  console.log('');
  console.log('  board-state');
  console.log(`  API           : ${base}${API_PREFIX}`);
  console.log(`  MCP           : ${base}${API_PREFIX}/mcp`);
  console.log(`  Lease         : ${context.env.LEASE_SECONDS}s   arm offline after ${context.env.ARM_OFFLINE_SECONDS}s`);
  console.log(`  Discovery     : not available locally (needs mimOE); /mesh will say so`);
  console.log('');
  console.log('  Ctrl+C to stop.');
  console.log('');
});

process.on('SIGINT', () => { context.storage.flush?.(); process.exit(0); });
