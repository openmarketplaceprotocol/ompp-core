// HTTP binding of an OMPP node (spec §13). Node built-ins only.

import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { SPEC_DIR } from '../core/schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 3 * 1024 * 1024;
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
};

export const ROUTES = [
  ['GET', '/.well-known/ompp'],
  ['GET', '/ompp/v0/listings'],
  ['GET', '/ompp/v0/listings/{listing_id}'],
  ['GET', '/ompp/v0/feed'],
  ['POST', '/ompp/v0/messages'],
  ['POST', '/ompp/v0/query'],
  ['GET', '/ompp/v0/schemas'],
  ['GET', '/ompp/v0/schemas/{file}'],
  ['GET', '/ompp/v0/openapi.json'],
];

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...headers });
  res.end(data);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('request body too large'), { status: 413, code: 'too_large' }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('request body is not valid JSON'), { status: 400, code: 'invalid_json' }));
      }
    });
    req.on('error', reject);
  });
}

/** Files served under /ompp/v0/schemas/: the core schemas, and schema and manifest of every profile the node offers. */
function schemaFiles(node) {
  const out = { __proto__: null };
  for (const f of readdirSync(join(SPEC_DIR, 'schemas'))) if (f.endsWith('.schema.json')) out[f] = join(SPEC_DIR, 'schemas', f);
  for (const p of node.profiles.values()) {
    out[`profile.${p.name}.${p.version}.schema.json`] = join(p.dir, 'schema.json');
    out[`profile.${p.name}.${p.version}.manifest.json`] = join(p.dir, 'profile.json');
  }
  return out;
}

/**
 * @param {import('./node.js').OmppNode} node
 * @param {{adminToken?: string}} [opts]
 */
export function createServer(node, opts = {}) {
  const landing = readFileSync(join(here, 'landing.html'), 'utf8');
  const schemas = schemaFiles(node);
  const isAdmin = (req) => {
    if (!opts.adminToken) return false;
    const given = Buffer.from(String(req.headers.authorization ?? ''));
    const want = Buffer.from('Bearer ' + opts.adminToken);
    return given.length === want.length && timingSafeEqual(given, want);
  };

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const q = Object.fromEntries(url.searchParams);
      if (req.method === 'OPTIONS') return send(res, 204, '');

      if (req.method === 'GET') {
        if (path === '/') return send(res, 200, landing, { 'content-type': 'text/html; charset=utf-8' });
        if (path === '/healthz') return send(res, node.journal.stopped ? 503 : 200, { ok: !node.journal.stopped, node: node.did });
        if (path === '/.well-known/ompp') return send(res, 200, node.descriptor());
        if (path === '/ompp/v0/listings') return send(res, 200, node.listListings(q));
        if (path.startsWith('/ompp/v0/listings/')) {
          const item = node.getListing(decodeURIComponent(path.slice('/ompp/v0/listings/'.length)));
          return item ? send(res, 200, item) : send(res, 404, { error: { code: 'not_found', message: 'no such listing on this node' } });
        }
        if (path === '/ompp/v0/feed') return send(res, 200, node.feed(Number(q.after) || 0, Number(q.limit) || 200));
        if (path === '/ompp/v0/schemas') return send(res, 200, { schemas: Object.keys(schemas).sort() });
        if (path.startsWith('/ompp/v0/schemas/')) {
          const f = schemas[decodeURIComponent(path.slice('/ompp/v0/schemas/'.length))];
          return f ? send(res, 200, readFileSync(f), { 'content-type': 'application/schema+json' }) : send(res, 404, { error: { code: 'not_found', message: 'no such schema' } });
        }
        if (path === '/ompp/v0/openapi.json') {
          const f = join(SPEC_DIR, 'openapi.json');
          return send(res, 200, readFileSync(f));
        }
        if (path === '/admin/status') return isAdmin(req) ? send(res, 200, node.status()) : send(res, 401, { error: { code: 'forbidden', message: 'admin token required' } });
      }

      if (req.method === 'POST') {
        if (path === '/ompp/v0/messages') {
          const out = await node.handleMessage(await readJson(req));
          return send(res, out.http, out.body);
        }
        if (path === '/ompp/v0/query') {
          const out = await node.handleQuery(await readJson(req));
          return send(res, out.http, out.body);
        }
        if (path === '/admin/sync') {
          if (!isAdmin(req)) return send(res, 401, { error: { code: 'forbidden', message: 'admin token required' } });
          const peers = await node.syncPeers();
          await node.pumpRelay();
          return send(res, 200, { peers });
        }
      }
      return send(res, 404, { error: { code: 'not_found', message: `no route ${req.method} ${path}` } });
    } catch (e) {
      if (e.status) return send(res, e.status, { error: { code: e.code, message: e.message } });
      node.log('http error', e);
      return send(res, 500, { error: { code: 'internal_error', message: 'internal error' } });
    }
  });
}

/**
 * Start listening. Resolves with { server, port }.
 * @param {import('./node.js').OmppNode} node
 * @param {{port?: number, host?: string, adminToken?: string}} [opts]
 */
export function listen(node, { port = 0, host = '127.0.0.1', adminToken } = {}) {
  const server = createServer(node, { adminToken });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ server, port: /** @type {import('node:net').AddressInfo} */ (server.address()).port }));
  });
}
