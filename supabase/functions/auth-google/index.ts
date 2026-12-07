// POST { id_token, nonce, device } -> { ok, token, is_new, name }.
// The browser got the ID token from Google's sign-in page (redirect flow).
// We verify it here, require a Workspace account on an allowed domain, hash
// the email exactly as the other sign-in paths do, and open a session. The
// email and name are used for this request only; the name is passed back so
// onboarding can suggest it, and is stored only if the person confirms it.
import { emailHash, hmacHex, randomToken, sha256Hex, verifyGoogleIdToken } from '../_shared/logic.ts';
import { clientIp, config, fail, googleKeys, json, rpc, serve } from '../_shared/runtime.ts';

serve(async (req, body) => {
  if (!config.googleClientId) return fail(req, 500, 'not_configured', 'Google sign-in is not configured yet (GOOGLE_CLIENT_ID).');
  const idToken = String(body.id_token ?? '');
  const nonce = String(body.nonce ?? '');

  const ipHash = await hmacHex(config.pepper, `ip:${clientIp(req)}`);
  const allowed = await rpc<boolean>('auth_rate_hit', { p_bucket: `google:ip:${ipHash}`, p_max: 600, p_window_seconds: 3600 });
  if (!allowed) return fail(req, 429, 'rate_limited', 'Too many sign-in attempts. Please wait a few minutes and try again.');

  const opts = { clientId: config.googleClientId, nonce, allowedDomains: config.allowedDomains, issuers: config.googleIssuers };
  let check = await verifyGoogleIdToken(idToken, { ...opts, jwks: await googleKeys() });
  // Google rotates its keys; refetch once if the token names a key we don't have.
  if (!check.ok && check.retryKeys) check = await verifyGoogleIdToken(idToken, { ...opts, jwks: await googleKeys(true) });
  if (!check.ok) return fail(req, 400, check.error, check.detail);

  const token = randomToken();
  const res = await rpc<{ ok: boolean; is_new?: boolean; error?: string; detail?: string }>('auth_google_sign_in', {
    p_email_hash: await emailHash(config.pepper, check.email),
    p_nonce_hash: await sha256Hex(`nonce:${nonce}`),
    p_token_hash: await sha256Hex(token),
    p_device: String(body.device ?? '').slice(0, 80),
    p_is_admin: config.adminEmails.includes(check.email),
  });
  if (!res.ok) return fail(req, 400, res.error ?? 'invalid_token', res.detail ?? 'Sign-in failed. Please try again.');
  return json(req, { ok: true, token, is_new: res.is_new, name: res.is_new ? check.name : undefined });
});
