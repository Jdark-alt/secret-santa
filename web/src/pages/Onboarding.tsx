import { useEffect, useState, type FormEvent } from 'react';
import { rpc, type Me } from '../api';
import { track } from '../analytics';
import { returnTo, useAuth, useMe } from '../auth';
import { config } from '../config';
import { Link, navigate } from '../router';
import { Avatar, Button, Field, errorText } from '../ui';
import { SUGGESTED_NAME_KEY } from './SignIn';

export const AVATARS = ['🦌', '⛄', '🎄', '🐧', '🦊', '🍪', '🧦', '⭐', '🔔', '🕯️', '🍫', '🐻‍❄️'];

export function Onboarding() {
  const me = useMe();
  const { setMe } = useAuth();
  // Suggest the name Google gave us at sign-in (kept in this tab only until
  // the person confirms it here).
  const [name, setName] = useState(() => me.display_name || sessionStorage.getItem(SUGGESTED_NAME_KEY) || '');
  const [department, setDepartment] = useState(me.department ?? '');
  const [emoji, setEmoji] = useState<string | null>(me.avatar_emoji);
  const [shareUsage, setShareUsage] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => track('onboarding_viewed'), []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return setError('Choose the name colleagues will see.');
    setBusy(true);
    setError(null);
    try {
      const updated = await rpc<Me>('onboarding_complete', {
        p_display_name: name.trim(),
        p_department: department.trim() || null,
        p_avatar_emoji: emoji,
        p_analytics_opt_out: !shareUsage,
      });
      sessionStorage.removeItem(SUGGESTED_NAME_KEY);
      setMe(updated);
      navigate(returnTo.take() ?? '/', { replace: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="narrow onboarding">
      <p className="eyebrow">Welcome to {config.appName}</p>
      <h1 className="display-sm">Let’s get you set up</h1>
      <form className="card" onSubmit={submit}>
        <Field id="name" label="Your name" hint="This is what colleagues in your groups will see." error={error}>
          <input id="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoComplete="name" autoFocus required />
        </Field>
        <Field id="dept" label="Team or department (optional)" hint="Used for the company dashboard, e.g. “Sales” or “Engineering”.">
          <input id="dept" value={department} onChange={(e) => setDepartment(e.target.value)} maxLength={60} autoComplete="organization-title" />
        </Field>
        <fieldset className="field">
          <legend>Pick an avatar (optional)</legend>
          <div className="emoji-grid">
            <button type="button" className={`emoji-choice${emoji === null ? ' selected' : ''}`} onClick={() => setEmoji(null)} aria-pressed={emoji === null} aria-label="Use my initial">
              <Avatar name={name || '?'} size="sm" />
            </button>
            {AVATARS.map((a) => (
              <button key={a} type="button" className={`emoji-choice${emoji === a ? ' selected' : ''}`} onClick={() => setEmoji(a)} aria-pressed={emoji === a}>
                {a}
              </button>
            ))}
          </div>
        </fieldset>

        <div className="privacy-box">
          <h2>Your privacy, in plain words</h2>
          <ul className="checklist">
            <li>Google confirmed your work account, then we stored only a scrambled fingerprint of your email.</li>
            <li>Only the person who draws you sees your wishlist. Pairings stay secret until your group finishes.</li>
            <li>You can download or delete all your data from <em>Devices &amp; privacy</em> at any time.</li>
          </ul>
          <label className="check">
            <input type="checkbox" checked={shareUsage} onChange={(e) => setShareUsage(e.target.checked)} />
            <span>
              <strong>Help improve the app.</strong> Share anonymous usage events, like “joined a group” or “opened the
              dashboard”, under a random ID. Never your name, wishlist or pairings. You can change this any time.
            </span>
          </label>
        </div>
        <Button type="submit" block loading={busy}>Let’s go</Button>
        <p className="fine center"><Link to="/privacy">Full privacy notice</Link></p>
      </form>
    </div>
  );
}
