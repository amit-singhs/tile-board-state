/**
 * A Node.js stand-in for the mimOE runtime, so the board-state mim can be run
 * and tested on any machine without installing mimOE.
 *
 * It provides the same objects mimOE passes to a mim:
 *   context.env      environment variables given at deploy time
 *   context.info     runtime info (httpPort, nodeId, ...)
 *   context.storage  key/value store (persisted to a JSON file here)
 *   context.http     HTTP client with mimOE's request({url,type,headers,data,success,error}) API
 * and adapts Node's req/res to the mim's { url, method, headers, body } / res API.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export function createFileStorage(file) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { data = {}; }
  let timer = null;
  const flush = () => {
    timer = null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
  };
  return {
    getItem: (k) => (Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); if (!timer) timer = setTimeout(flush, 50); },
    removeItem: (k) => { delete data[k]; if (!timer) timer = setTimeout(flush, 50); },
    eachItem: (cb) => { Object.keys(data).forEach((k) => cb(k, data[k])); },
    clear: () => { data = {}; flush(); },
    flush,
  };
}

/** mimOE-style HTTP client (used by @mimik/agent-kit and mims). Supports mode: 'stream'. */
export function createHttpClient() {
  return {
    request(opts) {
      const headers = Object.assign({}, opts.headers || {});
      if (opts.authorization && !headers.Authorization && !headers.authorization) headers.Authorization = opts.authorization;
      let body = opts.data;
      if (body !== undefined && body !== null && typeof body !== 'string') {
        body = JSON.stringify(body);
        if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
      }
      fetch(opts.url, { method: opts.type || 'GET', headers, body })
        .then(async (resp) => {
          if (opts.mode === 'stream') {
            const reader = resp.body.getReader();
            const dec = new TextDecoder();
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              opts.success && opts.success({ done: false, data: dec.decode(value, { stream: true }), statusCode: resp.status });
            }
            opts.success && opts.success({ done: true, statusCode: resp.status });
            return;
          }
          const text = await resp.text();
          if (resp.status >= 400 && opts.error) opts.error({ statusCode: resp.status, message: text, content: text });
          else opts.success && opts.success({ data: text, statusCode: resp.status });
        })
        .catch((err) => opts.error && opts.error(err));
    },
  };
}

export function createContext({ env = {}, storageFile, httpPort }) {
  return {
    env,
    info: {
      httpPort,
      nodeId: 'local-' + os.hostname(),
      runtime: 'board-state local mimOE emulation (Node ' + process.version + ')',
    },
    storage: createFileStorage(storageFile),
    http: createHttpClient(),
  };
}

/** Invoke a mim handler with a plain request; resolves { status, headers, body }. */
export function invokeMim(handler, context, { method = 'GET', url = '/', headers = {}, body = '' }) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      _headers: {},
      _chunks: [],
      setHeader(k, v) { this._headers[k] = v; },
      write(c) { this._chunks.push(String(c)); },
      end(c) {
        if (c !== undefined && c !== null) this._chunks.push(String(c));
        resolve({ status: this.statusCode, headers: this._headers, body: this._chunks.join('') });
      },
    };
    handler(context, { method, url, headers, body }, res);
  });
}

/** Load the mim exactly the way mimOE would: evaluate the module, read mimikModule.exports. */
export async function loadMimHandler(entryUrl) {
  globalThis.mimikModule = globalThis.mimikModule || {};
  await import(entryUrl);
  const handler = globalThis.mimikModule.exports;
  if (typeof handler !== 'function') throw new Error('mim did not export a handler via mimikModule.exports');
  return handler;
}
