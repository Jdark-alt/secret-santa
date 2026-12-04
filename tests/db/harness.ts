// Test harness: spins up a fresh database per test file, applies the real
// migrations, and calls API functions *as the anon role* exactly like the
// browser does through the Supabase Data API.
//
// Needs a Postgres server. Set TEST_DATABASE_URL (default below matches the
// CI service container).
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const ADMIN_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const ROOT = join(import.meta.dirname, '..', '..');

export class ApiError extends Error {
  constructor(public code: string, public detail: string) {
    super(`${code}: ${detail}`);
  }
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

type Role = 'anon' | 'service_role';
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export class TestDb {
  private constructor(
    public client: pg.Client,
    private name: string,
  ) {}

  static async create(): Promise<TestDb> {
    const name = `ss_test_${randomBytes(6).toString('hex')}`;
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();

    const url = new URL(ADMIN_URL);
    url.pathname = `/${name}`;
    const client = new pg.Client({ connectionString: url.toString() });
    await client.connect();
    await client.query('set client_min_messages = warning');
    await client.query(readFileSync(join(ROOT, 'tests/db/bootstrap.sql'), 'utf8'));
    const dir = join(ROOT, 'supabase/migrations');
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      await client.query(readFileSync(join(dir, f), 'utf8'));
    }
    return new TestDb(client, name);
  }

  async close() {
    await this.client.end();
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`drop database if exists ${this.name} with (force)`);
    await admin.end();
  }

  // One connection, so calls are queued to keep each transaction isolated.
  private queue: Promise<unknown> = Promise.resolve();
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Call public.<fn>(named args) as the given API role. */
  call(fn: string, args: Record<string, unknown> = {}, role: Role = 'anon'): Promise<Json> {
    return this.serial(() => this.callNow(fn, args, role));
  }

  private async callNow(fn: string, args: Record<string, unknown>, role: Role): Promise<Json> {
    const keys = Object.keys(args);
    const params = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
    const values = keys.map((k) => {
      const v = args[k];
      return v !== null && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v;
    });
    await this.client.query('begin');
    try {
      await this.client.query(`set local role ${role}`);
      const res = await this.client.query(`select public.${fn}(${params}) as r`, values);
      await this.client.query('commit');
      return res.rows[0].r;
    } catch (e) {
      await this.client.query('rollback');
      const err = e as pg.DatabaseError;
      if (err.code === 'P0001') throw new ApiError(err.message, err.detail ?? '');
      throw e;
    }
  }

  /** Run raw SQL as the superuser (for setup and inspection only). */
  sql(text: string, values: unknown[] = []): Promise<Json[]> {
    return this.serial(async () => (await this.client.query(text, values)).rows);
  }

  /** Sign a user in through the real service-only auth functions. */
  async signIn(
    email: string,
    opts: { name?: string; department?: string; admin?: boolean; optOut?: boolean } = {},
  ): Promise<string> {
    const emailHash = sha256(email.toLowerCase());
    const code = '123456';
    await this.call('auth_store_code', { p_email_hash: emailHash, p_code_hash: sha256(code) }, 'service_role');
    const token = randomBytes(32).toString('base64url');
    const res = await this.call(
      'auth_verify_code',
      {
        p_email_hash: emailHash,
        p_code_hash: sha256(code),
        p_token_hash: sha256(token),
        p_device: 'Test device',
        p_is_admin: opts.admin ?? false,
      },
      'service_role',
    );
    if (!res.ok) throw new Error(`sign-in failed: ${JSON.stringify(res)}`);
    if (res.is_new) {
      await this.call('onboarding_complete', {
        p_session: token,
        p_display_name: opts.name ?? email.split('@')[0],
        p_department: opts.department ?? null,
        p_avatar_emoji: null,
        p_analytics_opt_out: opts.optOut ?? false,
      });
    }
    return token;
  }

  async userId(token: string): Promise<string> {
    return (await this.call('me', { p_session: token })).id;
  }
}

export const inDays = (n: number) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Create a group and have `others` join it via the shareable link. */
export async function groupWith(
  db: TestDb,
  organiser: string,
  others: string[],
  data: Record<string, unknown> = {},
): Promise<string> {
  const { id } = await db.call('group_create', {
    p_session: organiser,
    p_data: { name: 'Team Elves', exchange_date: inDays(14), ...data },
  });
  const g = await db.call('group_get', { p_session: organiser, p_group: id });
  for (const t of others) {
    await db.call('group_join', { p_session: t, p_kind: 'link', p_token: g.group.invite_token });
  }
  return id;
}
