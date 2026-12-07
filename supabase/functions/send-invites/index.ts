// POST { session, group_id, emails: string[] } -> emails single-use invite
// links. Addresses are used only to send; the database stores a hash of each
// invite token and nothing about the recipient.
import { appLink, checkWorkEmail, inviteEmail, randomToken, sha256Hex } from '../_shared/logic.ts';
import { config, emailEnabled, fail, json, rpc, sendEmail, serve } from '../_shared/runtime.ts';

serve(async (req, body) => {
  if (!emailEnabled()) return fail(req, 400, 'email_disabled', 'Email invites are turned off. Share the invite link instead.');
  const session = String(body.session ?? '');
  const groupId = String(body.group_id ?? '');
  const raw = Array.isArray(body.emails) ? body.emails.map(String) : [];
  if (!config.appUrl) return fail(req, 500, 'not_configured', 'APP_URL is not set for the invite function.');

  const valid = new Set<string>();
  const rejected: { email: string; reason: string }[] = [];
  for (const r of raw) {
    if (!r.trim()) continue;
    const c = checkWorkEmail(r, config.allowedDomains);
    if (c.ok) valid.add(c.email);
    else rejected.push({ email: r.trim(), reason: c.error });
  }
  const emails = [...valid];
  if (emails.length === 0) return json(req, { ok: true, sent: 0, failed: 0, rejected });
  if (emails.length > 50) return fail(req, 400, 'too_many', 'You can invite up to 50 people at a time.');

  const tokens = emails.map(() => randomToken());
  const created = await rpc<{ group_name: string; inviter: string }>('invites_create', {
    p_session: session,
    p_group: groupId,
    p_token_hashes: await Promise.all(tokens.map(sha256Hex)),
  });

  let sent = 0;
  let failed = 0;
  for (let i = 0; i < emails.length; i++) {
    const link = appLink(config.appUrl, `/join/email/${tokens[i]}`);
    try {
      await sendEmail({ to: emails[i], ...inviteEmail(config.appName, created.inviter, created.group_name, link) });
      sent++;
    } catch {
      failed++;
    }
  }
  return json(req, { ok: true, sent, failed, rejected });
});
