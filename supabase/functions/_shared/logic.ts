// Pure helpers shared by the Edge Functions. No Deno APIs here, so the same
// file is unit-tested under Node (tests/unit/logic.test.ts).

/** Parse a comma/space/newline separated list, lower-cased, de-duplicated. */
export function parseList(value: string | undefined | null): string[] {
  return [
    ...new Set(
      (value ?? '')
        .split(/[\s,;]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

/**
 * Normalise a work email so aliases map to one account:
 * trims, lower-cases and drops "+tag" sub-addressing (jo+santa@x → jo@x).
 * Returns null if it does not look like an email address.
 */
export function normaliseEmail(raw: string): string | null {
  const email = (raw ?? '').trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return null;
  const at = email.lastIndexOf('@');
  const local = email.slice(0, at).split('+')[0];
  if (!local) return null;
  return `${local}@${email.slice(at + 1)}`;
}

export function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

/** Exact domain match against the allow-list (subdomains must be listed). */
export function isAllowedDomain(email: string, allowed: string[]): boolean {
  return allowed.includes(domainOf(email));
}

export type EmailCheck =
  | { ok: true; email: string }
  | { ok: false; error: 'invalid_email' | 'domain_not_allowed'; detail: string };

export function checkWorkEmail(raw: string, allowed: string[]): EmailCheck {
  const email = normaliseEmail(raw);
  if (!email) {
    return { ok: false, error: 'invalid_email', detail: 'That does not look like an email address.' };
  }
  if (!isAllowedDomain(email, allowed)) {
    const list = allowed.map((d) => `@${d}`).join(' or ');
    return {
      ok: false,
      error: 'domain_not_allowed',
      detail: allowed.length
        ? `Please use your work email (${list}). This app is for colleagues only.`
        : 'Sign-in is not configured yet: no email domains are allowed.',
    };
  }
  return { ok: true, email };
}

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}

/** One-way, peppered hash of a normalised email (what the database stores). */
export const emailHash = (pepper: string, email: string) => hmacHex(pepper, `email:${email}`);

/** Hash of a sign-in code, bound to the email it was sent to. */
export const codeHash = (pepper: string, emailHashValue: string, code: string) =>
  hmacHex(pepper, `code:${emailHashValue}:${code}`);

/** Uniform random 6-digit code (rejection sampling, no modulo bias). */
export function generateCode(): string {
  const buf = new Uint32Array(1);
  const limit = 4294967296 - (4294967296 % 1_000_000);
  do crypto.getRandomValues(buf);
  while (buf[0] >= limit);
  return String(buf[0] % 1_000_000).padStart(6, '0');
}

/** 256-bit URL-safe random token. */
export function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Normalise a submitted code: digits only. */
export function cleanCode(raw: string): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length === 6 ? digits : null;
}

/** Allowed CORS origins: APP_URL's origin, plus any extras. */
export function allowedOrigins(appUrl: string | undefined, extra: string | undefined): string[] {
  const list = parseList(extra).map((o) => o.replace(/\/+$/, ''));
  if (appUrl) {
    try {
      list.push(new URL(appUrl).origin);
    } catch {
      /* ignore malformed APP_URL */
    }
  }
  return [...new Set(list)];
}

/** Build an absolute app link for a hash route, e.g. "#/join/email/abc". */
export function appLink(appUrl: string, hashRoute: string): string {
  const base = appUrl.replace(/#.*$/, '').replace(/\/?$/, '/');
  return `${base}${hashRoute.startsWith('#') ? hashRoute : `#${hashRoute}`}`;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function layout(appName: string, body: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f6f1ea;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2a24">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" style="max-width:480px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:#1f4d3a;color:#fff;padding:20px 28px;font-size:18px;font-weight:700">🎁 ${escapeHtml(appName)}</td></tr>
<tr><td style="padding:28px">${body}</td></tr>
<tr><td style="padding:0 28px 24px;font-size:12px;color:#6b7a72">This app does not store your email address. It was used only to send this message.</td></tr>
</table></td></tr></table></body></html>`;
}

export function codeEmail(appName: string, code: string): { subject: string; html: string; text: string } {
  return {
    subject: `${code} is your ${appName} sign-in code`,
    text: `Your ${appName} sign-in code is ${code}. It expires in 10 minutes. If you did not ask for it, you can ignore this email.`,
    html: layout(
      appName,
      `<p style="margin:0 0 12px;font-size:16px">Here is your sign-in code:</p>
<p style="margin:0 0 16px;font-size:34px;font-weight:700;letter-spacing:8px;color:#b3261e">${code}</p>
<p style="margin:0;font-size:14px;color:#4a5750">It expires in 10 minutes. If you did not ask for it, you can safely ignore this email.</p>`,
    ),
  };
}

export function inviteEmail(
  appName: string,
  inviter: string,
  groupName: string,
  link: string,
): { subject: string; html: string; text: string } {
  return {
    subject: `${inviter} invited you to "${groupName}" on ${appName}`,
    text: `${inviter} invited you to join the Secret Santa group "${groupName}". Join here: ${link}\nYou will sign in with your work email.`,
    html: layout(
      appName,
      `<p style="margin:0 0 12px;font-size:16px"><strong>${escapeHtml(inviter)}</strong> invited you to join the Secret Santa group <strong>“${escapeHtml(groupName)}”</strong>.</p>
<p style="margin:20px 0"><a href="${escapeHtml(link)}" style="background:#b3261e;color:#fff;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600;display:inline-block">See the invite</a></p>
<p style="margin:0;font-size:13px;color:#4a5750">You will sign in with your work email. This invite works once.</p>`,
    ),
  };
}

// ---------------------------------------------------------------------------
// Google sign-in: verify an OpenID Connect ID token (RS256 JWT) against
// Google's published keys. Pure so it can be unit-tested with local keys.
// ---------------------------------------------------------------------------

export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export type Jwks = { keys: (JsonWebKey & { kid?: string })[] };

export type GoogleCheck =
  | { ok: true; email: string; name: string }
  | { ok: false; error: 'invalid_token' | 'domain_not_allowed' | 'not_workspace'; detail: string; retryKeys?: boolean };

function b64urlBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function b64urlJson(s: string): Record<string, unknown> | null {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
  } catch {
    return null;
  }
}

/**
 * Checks signature, issuer, audience, expiry, nonce, a verified email, and
 * that the account belongs to an allowed Google Workspace domain (the `hd`
 * claim, which only managed Workspace accounts carry). Returns the
 * normalised email and the name Google reports.
 */
export async function verifyGoogleIdToken(
  token: string,
  opts: { jwks: Jwks; clientId: string; nonce: string; allowedDomains: string[]; issuers?: string[]; now?: number },
): Promise<GoogleCheck> {
  const bad = (detail = 'Google sign-in could not be verified. Please try again.', retryKeys = false): GoogleCheck =>
    ({ ok: false, error: 'invalid_token', detail, retryKeys });
  const parts = (token ?? '').split('.');
  if (parts.length !== 3 || token.length > 8192) return bad();
  const header = b64urlJson(parts[0]);
  const claims = b64urlJson(parts[1]);
  if (!header || !claims || header.alg !== 'RS256') return bad();

  const jwk = opts.jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) return bad(undefined, true);
  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      'jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'],
    );
    valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`),
    );
  } catch {
    valid = false;
  }
  if (!valid) return bad();

  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!(opts.issuers ?? GOOGLE_ISSUERS).includes(String(claims.iss))) return bad();
  if (!opts.clientId || !aud.includes(opts.clientId)) return bad();
  if (typeof claims.exp !== 'number' || claims.exp < now - 60) return bad('That sign-in took too long. Please try again.');
  if (typeof claims.iat === 'number' && claims.iat > now + 300) return bad();
  if (!opts.nonce || claims.nonce !== opts.nonce) return bad();
  if (claims.email_verified !== true && claims.email_verified !== 'true') return bad('Your Google account email is not verified.');

  const email = normaliseEmail(String(claims.email ?? ''));
  if (!email) return bad();
  const list = opts.allowedDomains.map((d) => `@${d}`).join(' or ');
  const hd = String(claims.hd ?? '').toLowerCase();
  if (!opts.allowedDomains.includes(domainOf(email))) {
    return {
      ok: false, error: 'domain_not_allowed',
      detail: opts.allowedDomains.length
        ? `Please choose your work Google account (${list}). This app is for colleagues only.`
        : 'Sign-in is not configured yet: no email domains are allowed.',
    };
  }
  if (!hd || !opts.allowedDomains.includes(hd)) {
    return {
      ok: false, error: 'not_workspace',
      detail: `Please sign in with your company Google Workspace account (${list}), not a personal Google account.`,
    };
  }
  const name = String(claims.name ?? claims.given_name ?? '').trim().slice(0, 60);
  return { ok: true, email, name };
}
