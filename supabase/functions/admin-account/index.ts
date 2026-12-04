// POST { session, email, action } where action is lookup | deactivate |
// reactivate | revoke_sessions | delete. The admin types an email; it is
// hashed here so the database can find the account without storing emails.
import { emailHash, normaliseEmail } from '../_shared/logic.ts';
import { config, fail, json, rpc, serve } from '../_shared/runtime.ts';

const ACTIONS = ['lookup', 'deactivate', 'reactivate', 'revoke_sessions', 'delete'];

serve(async (req, body) => {
  const email = normaliseEmail(String(body.email ?? ''));
  if (!email) return fail(req, 400, 'invalid_email', 'Enter the person’s work email.');
  const action = String(body.action ?? '');
  if (!ACTIONS.includes(action)) return fail(req, 400, 'bad_request', 'Unknown action.');
  const result = await rpc('admin_account', {
    p_session: String(body.session ?? ''),
    p_email_hash: await emailHash(config.pepper, email),
    p_action: action,
  });
  return json(req, result);
});
