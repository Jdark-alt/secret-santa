import { beforeAll, describe, expect, it } from 'vitest';
import {
  allowedOrigins, appLink, checkWorkEmail, cleanCode, codeEmail, codeHash, emailHash, generateCode,
  inviteEmail, normaliseEmail, parseList, randomToken, sha256Hex, verifyGoogleIdToken, type Jwks,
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

describe('verifyGoogleIdToken', () => {
  const clientId = 'client-123.apps.googleusercontent.com';
  const nonce = 'n0nce-value';
  let jwks: Jwks;
  let privateKey: CryptoKey;
  let otherKey: CryptoKey;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  const sec = Math.floor(now / 1000);

  const b64url = (bytes: Uint8Array) =>
    Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  async function sign(claims: Record<string, unknown>, key = privateKey, kid = 'k1', alg = 'RS256') {
    const head = b64url(new TextEncoder().encode(JSON.stringify({ alg, kid, typ: 'JWT' })));
    const body = b64url(new TextEncoder().encode(JSON.stringify(claims)));
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
  }
  const good = (over: Record<string, unknown> = {}) => ({
    iss: 'https://accounts.google.com', aud: clientId, exp: sec + 3000, iat: sec - 10, nonce,
    email: 'Jo.Bloggs@Acme.com', email_verified: true, hd: 'acme.com', name: 'Jo Bloggs', ...over,
  });
  const verify = (token: string, extra: Partial<Parameters<typeof verifyGoogleIdToken>[1]> = {}) =>
    verifyGoogleIdToken(token, { jwks, clientId, nonce, allowedDomains: ['acme.com'], now, ...extra });

  beforeAll(async () => {
    const params = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
    const pair = (await crypto.subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
    const other = (await crypto.subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
    privateKey = pair.privateKey;
    otherKey = other.privateKey;
    jwks = { keys: [{ ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' }] };
  });

  it('accepts a valid Workspace token and normalises the email', async () => {
    expect(await verify(await sign(good()))).toEqual({ ok: true, email: 'jo.bloggs@acme.com', name: 'Jo Bloggs' });
  });

  it('accepts the issuer without https and an audience list', async () => {
    expect((await verify(await sign(good({ iss: 'accounts.google.com', aud: ['x', clientId] })))).ok).toBe(true);
  });

  it.each([
    ['a forged signature', async () => sign(good(), otherKey)],
    ['the wrong audience', async () => sign(good({ aud: 'someone-else' }))],
    ['the wrong issuer', async () => sign(good({ iss: 'https://evil.example' }))],
    ['an expired token', async () => sign(good({ exp: sec - 120 }))],
    ['a token from the future', async () => sign(good({ iat: sec + 3600 }))],
    ['a different nonce', async () => sign(good({ nonce: 'other' }))],
    ['a missing nonce', async () => sign(good({ nonce: undefined }))],
    ['an unverified email', async () => sign(good({ email_verified: false }))],
    ['a non-RS256 algorithm', async () => sign(good(), privateKey, 'k1', 'HS256')],
    ['garbage', async () => 'not.a.jwt'],
  ])('rejects %s', async (_label, make) => {
    const res = await verify(await make());
    expect(res).toMatchObject({ ok: false, error: 'invalid_token' });
  });

  it('asks for fresh keys when the key id is unknown', async () => {
    expect(await verify(await sign(good(), privateKey, 'k2'))).toMatchObject({ ok: false, retryKeys: true });
  });

  it('rejects other domains and personal Google accounts', async () => {
    expect(await verify(await sign(good({ email: 'jo@gmail.com', hd: undefined })))).toMatchObject({ error: 'domain_not_allowed' });
    // A personal Google account registered with a work address has no hd claim.
    expect(await verify(await sign(good({ hd: undefined })))).toMatchObject({ error: 'not_workspace' });
    expect(await verify(await sign(good({ hd: 'other.com' })))).toMatchObject({ error: 'not_workspace' });
  });

  it('works with a configured local issuer', async () => {
    const t = await sign(good({ iss: 'http://localhost:54321/fake-google' }));
    expect((await verify(t)).ok).toBe(false);
    expect((await verify(t, { issuers: ['http://localhost:54321/fake-google'] })).ok).toBe(true);
  });
});
