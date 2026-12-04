#!/usr/bin/env node
// Local development stack, no Supabase account needed:
//   * applies the migrations to a local Postgres database,
//   * runs the real Edge Functions under Deno,
//   * serves a tiny stand-in for Supabase's Data API on http://localhost:54321
//     (POST /rest/v1/rpc/<fn> and /functions/v1/<name>).
//
// Usage:  DATABASE_URL=postgres://... node scripts/local-stack.mjs [--fresh]
// Then:   npm run dev   (with .env.local pointing at http://localhost:54321)
//
// Sign in with any address @example.com; the code is shown on screen
// (EMAIL_PROVIDER=log + DEV_ECHO_CODES=true). Admin: admin@example.com.
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DB_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/secret_santa_local';
const PORT = Number(process.env.PORT ?? 54321);
const DENO = process.env.DENO_BIN ?? 'deno';
const ANON_KEY = 'local-anon-key';
const SERVICE_KEY = 'local-service-key';
const fresh = process.argv.includes('--fresh');

async function prepareDatabase() {
  const name = new URL(DB_URL).pathname.slice(1);
  const adminUrl = new URL(DB_URL);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  if (fresh) await admin.query(`drop database if exists "${name}" with (force)`);
  const exists = (await admin.query('select 1 from pg_database where datname = $1', [name])).rowCount;
  if (!exists) await admin.query(`create database "${name}"`);
  await admin.end();

  const client = new pg.Client({ connectionString: DB_URL });
  await client.connect();
  await client.query('set client_min_messages = warning');
  const hasSchema = (await client.query(`select 1 from pg_namespace where nspname = 'app'`)).rowCount;
  if (!hasSchema) {
    console.log('Applying migrations…');
    await client.query(readFileSync(join(ROOT, 'tests/db/bootstrap.sql'), 'utf8'));
    const dir = join(ROOT, 'supabase/migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await client.query(readFileSync(join(dir, f), 'utf8'));
      console.log(`  ✓ ${f}`);
    }
  }
  return client;
}

function startFunctions() {
  const dir = join(ROOT, 'supabase/functions');
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
    .map((d) => d.name);
  const ports = {};
  const children = [];
  names.forEach((name, i) => {
    const port = PORT + 100 + i;
    ports[name] = port;
    const child = spawn(DENO, ['run', '--allow-net', '--allow-env', '--allow-read', join(dir, name, 'index.ts')], {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...process.env,
        LOCAL_FUNCTION_PORT: String(port),
        SUPABASE_URL: `http://localhost:${PORT}`,
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
        EMAIL_HASH_PEPPER: process.env.EMAIL_HASH_PEPPER ?? 'local-development-pepper-not-secret-0123456789',
        ALLOWED_EMAIL_DOMAINS: process.env.ALLOWED_EMAIL_DOMAINS ?? 'example.com',
        ADMIN_EMAILS: process.env.ADMIN_EMAILS ?? 'admin@example.com',
        APP_URL: process.env.APP_URL ?? 'http://localhost:5173/',
        ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS ?? 'http://localhost:5173,http://localhost:4173,http://127.0.0.1:5173',
        EMAIL_PROVIDER: 'log',
        DEV_ECHO_CODES: 'true',
      },
    });
    child.on('exit', (code) => code && console.error(`function ${name} exited (${code})`));
    children.push(child);
  });
  const stop = () => children.forEach((c) => c.kill());
  process.on('exit', stop);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  return ports;
}

function cors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Headers', 'authorization, x-client-info, apikey, content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
}

const readBody = (req) =>
  new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });

async function main() {
  const db = await prepareDatabase();
  const ports = startFunctions();
  let queue = Promise.resolve(); // one connection: serialise calls
  const serial = (work) => (queue = queue.then(work, work));

  http
    .createServer(async (req, res) => {
      if (req.method === 'OPTIONS') {
        cors(res, req.headers.origin);
        res.writeHead(204).end();
        return;
      }
      const body = await readBody(req);
      const url = new URL(req.url, 'http://x');

      const fnMatch = url.pathname.match(/^\/functions\/v1\/([\w-]+)$/);
      if (fnMatch) {
        const port = ports[fnMatch[1]];
        if (!port) {
          cors(res, req.headers.origin);
          res.writeHead(404).end('{}');
          return;
        }
        try {
          const r = await fetch(`http://localhost:${port}/`, {
            method: req.method,
            body: req.method === 'POST' ? body : undefined,
            headers: { 'content-type': 'application/json', origin: req.headers.origin ?? '', 'x-forwarded-for': '127.0.0.1' },
          });
          res.writeHead(r.status, {
            'content-type': 'application/json',
            'access-control-allow-origin': r.headers.get('access-control-allow-origin') ?? '*',
          });
          res.end(await r.text());
        } catch (e) {
          cors(res, req.headers.origin);
          res.writeHead(502).end(JSON.stringify({ ok: false, error: 'function_unavailable', detail: String(e) }));
        }
        return;
      }

      cors(res, req.headers.origin);
      const rpcMatch = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/);
      if (!rpcMatch || req.method !== 'POST') {
        res.writeHead(404).end('{}');
        return;
      }
      const key = req.headers.apikey;
      if (key !== ANON_KEY && key !== SERVICE_KEY) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'Invalid API key' }));
        return;
      }
      const role = key === SERVICE_KEY ? 'service_role' : 'anon';
      const args = body ? JSON.parse(body) : {};
      const names = Object.keys(args);
      const values = names.map((n) =>
        args[n] !== null && typeof args[n] === 'object' && !Array.isArray(args[n]) ? JSON.stringify(args[n]) : args[n],
      );
      const sql = `select public.${rpcMatch[1]}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`;
      await serial(async () => {
        try {
          await db.query('begin');
          await db.query(`set local role ${role}`);
          const out = await db.query(sql, values);
          await db.query('commit');
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out.rows[0].r));
        } catch (e) {
          await db.query('rollback').catch(() => undefined);
          const status = e.code === 'P0001' ? 400 : e.code === '42501' ? 401 : e.code === '42883' ? 404 : 500;
          if (status === 500) console.error(e);
          res
            .writeHead(status, { 'content-type': 'application/json' })
            .end(JSON.stringify({ code: e.code, message: e.message, details: e.detail ?? null, hint: null }));
        }
      });
    })
    .listen(PORT, () => {
      console.log(`\nLocal API on http://localhost:${PORT}`);
      console.log('Put this in .env.local:');
      console.log(`  VITE_SUPABASE_URL=http://localhost:${PORT}\n  VITE_SUPABASE_ANON_KEY=${ANON_KEY}\n  VITE_ALLOWED_EMAIL_DOMAINS=example.com`);
    });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
