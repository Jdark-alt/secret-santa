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
// Sign in through the stand-in Google page it serves at /fake-google (pick
// any address @example.com; tick "personal account" to test the Workspace
// check). Email codes also work if VITE_EMAIL_ENABLED=true (the code is shown
// on screen). Admin: admin@example.com.
import { spawn } from 'node:child_process';
import { createHash, createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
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
const BASE = `http://localhost:${PORT}`;

// ---------------------------------------------------------------------------
// Stand-in Google (local only): an OpenID Connect authorize page and a key
// set, so the real auth-google function and sign-in flow run unchanged.
// ---------------------------------------------------------------------------
const GOOGLE_CLIENT_ID = 'local-google-client';
const GOOGLE_ISSUER = `${BASE}/fake-google`;
const googleKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = `local-${randomUUID().slice(0, 8)}`;
const jwks = { keys: [{ ...googleKeys.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }] };
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const isLocal = (u) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(u);

function signIdToken(claims) {
  const head = b64url(JSON.stringify({ alg: 'RS256', kid: KID, typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(googleKeys.privateKey);
  return `${head}.${body}.${b64url(sig)}`;
}

function fakeGoogle(url, res) {
  const q = url.searchParams;
  const redirect = q.get('redirect_uri') ?? '';
  if (url.pathname === '/fake-google/certs') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(jwks));
    return;
  }
  if (!isLocal(redirect)) {
    res.writeHead(400, { 'content-type': 'text/plain' }).end('redirect_uri must be a localhost URL');
    return;
  }
  if (url.pathname === '/fake-google/authorize') {
    const hidden = ['redirect_uri', 'state', 'nonce', 'client_id', 'hd']
      .map((k) => `<input type="hidden" name="${k}" value="${esc(q.get(k))}">`).join('');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Stand-in Google sign-in</title>
<style>body{font:16px system-ui;max-width:420px;margin:40px auto;padding:0 20px;color:#1f1f1f}
label{display:block;margin:14px 0 4px;font-weight:600}input[type=email],input[type=text]{width:100%;padding:10px;font:inherit;box-sizing:border-box}
.row{display:flex;gap:8px;margin-top:18px}button{padding:10px 16px;font:inherit}small{color:#666}</style>
<h1>Choose an account</h1><p><small>Local stand-in for Google. Nothing leaves your machine.</small></p>
<form action="/fake-google/approve">${hidden}
<label for="email">Email</label><input id="email" name="email" type="email" required placeholder="you@example.com">
<label for="name">Name</label><input id="name" name="name" type="text" placeholder="Jo Bloggs">
<label><input type="checkbox" name="personal" value="1"> Personal Google account (no Workspace)</label>
<div class="row"><button type="submit">Continue</button><button type="submit" name="cancel" value="1">Cancel</button></div></form>`);
    return;
  }
  if (url.pathname === '/fake-google/approve') {
    const back = new URLSearchParams({ state: q.get('state') ?? '' });
    if (q.get('cancel')) {
      back.set('error', 'access_denied');
    } else {
      const email = (q.get('email') ?? '').trim().toLowerCase();
      const now = Math.floor(Date.now() / 1000);
      back.set('id_token', signIdToken({
        iss: GOOGLE_ISSUER, aud: q.get('client_id'), sub: createHash('sha256').update(email).digest('hex').slice(0, 21),
        email, email_verified: true, name: q.get('name') || email.split('@')[0],
        ...(q.get('personal') ? {} : { hd: email.split('@')[1] }),
        nonce: q.get('nonce'), iat: now, exp: now + 3600,
      }));
    }
    res.writeHead(302, { location: `${redirect}#${back}` }).end();
    return;
  }
  res.writeHead(404).end();
}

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
        GOOGLE_CLIENT_ID,
        GOOGLE_ISSUER,
        GOOGLE_JWKS_URL: `${GOOGLE_ISSUER}/certs`,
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
      if (url.pathname.startsWith('/fake-google/')) return fakeGoogle(url, res);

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
      console.log(`  VITE_SUPABASE_URL=${BASE}\n  VITE_SUPABASE_ANON_KEY=${ANON_KEY}\n  VITE_ALLOWED_EMAIL_DOMAINS=example.com`);
      console.log(`  VITE_GOOGLE_CLIENT_ID=${GOOGLE_CLIENT_ID}\n  VITE_GOOGLE_AUTH_URL=${GOOGLE_ISSUER}/authorize`);
    });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
