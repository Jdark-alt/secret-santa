import { describe, expect, it } from 'vitest';
import {
  allowedOrigins, appLink, checkWorkEmail, cleanCode, codeEmail, codeHash, emailHash, generateCode,
  inviteEmail, normaliseEmail, parseList, randomToken, sha256Hex,
} from '../../supabase/functions/_shared/logic';
import { createHash } from 'node:crypto';

describe('email handling', () => {
  it('normalises case, whitespace and +aliases', () => {
    expect(normaliseEmail('  Jo.Smith+Santa@Acme.COM ')).toBe('jo.smith@acme.com');
    expect(normaliseEmail('not-an-email')).toBeNull();
    expect(normaliseEmail('a@b')).toBeNull();
    expect(normaliseEmail('+tag@acme.com')).toBeNull();
    expect(normaliseEmail('"x"@acme.com')).toBeNull();
  });

  it('only allows exact allow-listed domains', () => {
    const allowed = parseList('acme.com, acme.co.uk');
    expect(checkWorkEmail('jo@acme.com', allowed)).toEqual({ ok: true, email: 'jo@acme.com' });
    expect(checkWorkEmail('jo@ACME.co.uk', allowed).ok).toBe(true);
    expect(checkWorkEmail('jo@evil-acme.com', allowed)).toMatchObject({ ok: false, error: 'domain_not_allowed' });
    expect(checkWorkEmail('jo@acme.com.evil.io', allowed)).toMatchObject({ ok: false, error: 'domain_not_allowed' });
    expect(checkWorkEmail('jo@mail.acme.com', allowed)).toMatchObject({ ok: false, error: 'domain_not_allowed' });
    expect(checkWorkEmail('jo@gmail.com', allowed)).toMatchObject({ detail: expect.stringContaining('@acme.com or @acme.co.uk') });
    expect(checkWorkEmail('jo@acme.com', [])).toMatchObject({ ok: false });
  });

  it('hashes emails with a pepper so the same person always maps to one account', async () => {
    const a = await emailHash('pepper-one-0123456789-0123456789-xx', 'jo@acme.com');
    const b = await emailHash('pepper-one-0123456789-0123456789-xx', 'jo@acme.com');
    const c = await emailHash('pepper-two-0123456789-0123456789-xx', 'jo@acme.com');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toContain('acme');
    expect(await codeHash('p', a, '123456')).not.toBe(await codeHash('p', b + 'x', '123456'));
  });

  it('sha256Hex matches the database app.sha256()', async () => {
    expect(await sha256Hex('token')).toBe(createHash('sha256').update('token').digest('hex'));
  });
});

describe('codes and tokens', () => {
  it('generates 6-digit codes', () => {
    const codes = new Set(Array.from({ length: 2000 }, generateCode));
    for (const c of codes) expect(c).toMatch(/^\d{6}$/);
    expect(codes.size).toBeGreaterThan(1990);
  });

  it('accepts codes typed with spaces or dashes', () => {
    expect(cleanCode(' 123-456 ')).toBe('123456');
    expect(cleanCode('12345')).toBeNull();
  });

  it('generates 256-bit URL-safe tokens', () => {
    const t = randomToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(t);
  });
});

describe('links and CORS', () => {
  it('builds hash-route links that work on GitHub Pages sub-paths', () => {
    expect(appLink('https://me.github.io/secret-santa', '/join/email/abc')).toBe('https://me.github.io/secret-santa/#/join/email/abc');
    expect(appLink('https://santa.acme.com/', '#/x')).toBe('https://santa.acme.com/#/x');
  });

  it('derives allowed origins from APP_URL plus extras', () => {
    expect(allowedOrigins('https://me.github.io/secret-santa/', 'http://localhost:5173/')).toEqual([
      'http://localhost:5173',
      'https://me.github.io',
    ]);
  });
});

describe('email templates', () => {
  it('escapes user-provided text', () => {
    const m = inviteEmail('Santa', '<b>Eve</b>', 'Team "A"', 'https://x/#/join');
    expect(m.html).not.toContain('<b>Eve</b>');
    expect(m.html).toContain('&lt;b&gt;Eve&lt;/b&gt;');
    expect(codeEmail('Santa', '012345').subject).toContain('012345');
  });
});
