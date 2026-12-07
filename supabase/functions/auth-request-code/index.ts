// POST { email } -> emails a 6-digit sign-in code to an allow-listed work
// address. Only a peppered hash of the address reaches the database.
import { checkWorkEmail, codeEmail, codeHash, emailHash, generateCode, hmacHex } from '../_shared/logic.ts';
import { clientIp, config, emailEnabled, fail, json, rpc, sendEmail, serve } from '../_shared/runtime.ts';

serve(async (req, body) => {
  if (!emailEnabled()) return fail(req, 400, 'email_disabled', 'Email codes are turned off. Please sign in with Google.');
  const check = checkWorkEmail(String(body.email ?? ''), config.allowedDomains);
  if (!check.ok) return fail(req, 400, check.error, check.detail);

  const eh = await emailHash(config.pepper, check.email);
  const ipHash = await hmacHex(config.pepper, `ip:${clientIp(req)}`);

  // Rate limits: per address, per network, and a global cap on email volume.
  // Offices often share one outbound IP, so the per-IP limit is generous;
  // the per-address limit is the main protection.
  const limits: [string, number, number][] = [
    [`code:email:${eh}`, 5, 15 * 60],
    [`code:ip:${ipHash}`, config.limitPerIpHour, 60 * 60],
    ['code:global', config.limitGlobalHour, 60 * 60],
  ];
  for (const [bucket, max, seconds] of limits) {
    const ok = await rpc<boolean>('auth_rate_hit', { p_bucket: bucket, p_max: max, p_window_seconds: seconds });
    if (!ok) return fail(req, 429, 'rate_limited', 'Too many sign-in attempts. Please wait a few minutes and try again.');
  }

  const code = generateCode();
  await rpc('auth_store_code', { p_email_hash: eh, p_code_hash: await codeHash(config.pepper, eh, code) });
  await sendEmail({ to: check.email, ...codeEmail(config.appName, code) });

  return json(req, { ok: true, ...(config.devEchoCodes ? { dev_code: code } : {}) });
});
