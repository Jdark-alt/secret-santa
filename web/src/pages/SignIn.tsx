import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, fn } from '../api';
import { returnTo, useAuth } from '../auth';
import { config } from '../config';
import { deviceLabel } from '../device';
import { Link, navigate } from '../router';
import { Button, Field, Notice, errorText } from '../ui';

export function SignIn() {
  const auth = useAuth();
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [devCode, setDevCode] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const codeRef = useRef<HTMLInputElement>(null);
  const joining = sessionStorage.getItem('ss.returnTo')?.startsWith('/join/');

  useEffect(() => {
    if (cooldown <= 0) return;
    const t = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  const domainHint = config.allowedDomains.length
    ? `Use your ${config.allowedDomains.map((d) => `@${d}`).join(' or ')} address.`
    : 'Use your work email address.';

  async function requestCode(e?: FormEvent) {
    e?.preventDefault();
    setError(null);
    const value = email.trim();
    if (!value) return setError('Enter your work email.');
    const domain = value.split('@')[1]?.toLowerCase();
    if (config.allowedDomains.length && domain && !config.allowedDomains.includes(domain)) {
      return setError(`${domainHint} This app is for colleagues only.`);
    }
    setBusy(true);
    try {
      const res = await fn<{ ok: true; dev_code?: string }>('auth-request-code', { email: value });
      setDevCode(res.dev_code ?? null);
      setStep('code');
      setCode('');
      setCooldown(30);
      setTimeout(() => codeRef.current?.focus(), 50);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function verify(value = code) {
    setError(null);
    const digits = value.replace(/\D/g, '');
    if (digits.length !== 6) return setError('Enter the 6-digit code from the email.');
    setBusy(true);
    try {
      const res = await fn<{ token: string; is_new: boolean }>('auth-verify-code', {
        email: email.trim(), code: digits, device: deviceLabel(),
      });
      const me = await auth.signedIn(res.token);
      // New users go through onboarding first; it picks up the return path.
      if (me.onboarded) navigate(returnTo.take() ?? '/', { replace: true });
      else navigate('/', { replace: true });
    } catch (err) {
      setError(errorText(err));
      if (err instanceof ApiError && ['too_many_attempts', 'code_expired'].includes(err.code)) setCode('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="signin">
      <Link to="/" className="brand brand-centered" aria-label="Back to start">
        <span className="brand-mark" aria-hidden>🎁</span>
        <span className="brand-name">{config.appName}</span>
      </Link>
      <div className="card card-tag signin-card">
        <span className="tag-hole" aria-hidden />
        {step === 'email' ? (
          <form onSubmit={requestCode} noValidate>
            <h1>{joining ? 'Sign in to join the group' : 'Sign in'}</h1>
            <p className="muted">We’ll email you a 6-digit code. No password needed, and you’ll stay signed in on this device.</p>
            <Field id="email" label="Work email" hint={domainHint} error={error}>
              <input
                id="email" type="email" inputMode="email" autoComplete="email" autoCapitalize="none" spellCheck={false}
                value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus
                aria-describedby="email-hint" placeholder={`you@${config.allowedDomains[0] ?? 'company.com'}`}
              />
            </Field>
            <Button type="submit" block loading={busy}>Email me a code</Button>
          </form>
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); verify(); }} noValidate>
            <h1>Check your email</h1>
            <p className="muted">We sent a code to <strong>{email.trim()}</strong>. It expires in 10 minutes.</p>
            {devCode ? (
              <Notice kind="warn">Development mode: your code is <strong className="mono">{devCode}</strong></Notice>
            ) : null}
            <Field id="code" label="6-digit code" error={error}>
              <input
                id="code" ref={codeRef} className="code-input" inputMode="numeric" autoComplete="one-time-code"
                pattern="[0-9]*" maxLength={7} value={code}
                onChange={(e) => {
                  const v = e.target.value.replace(/[^\d]/g, '').slice(0, 6);
                  setCode(v);
                  if (v.length === 6) verify(v);
                }}
              />
            </Field>
            <Button type="submit" block loading={busy}>Sign in</Button>
            <div className="signin-alt">
              <button type="button" className="link" disabled={cooldown > 0 || busy} onClick={() => requestCode()}>
                {cooldown > 0 ? `Resend code (${cooldown}s)` : 'Resend code'}
              </button>
              <button type="button" className="link" onClick={() => { setStep('email'); setError(null); }}>
                Use a different email
              </button>
            </div>
            <p className="fine">Not there? Check your junk folder. Company filters sometimes hold new senders for a few minutes.</p>
          </form>
        )}
      </div>
      <p className="fine center">
        By signing in you agree to the <Link to="/privacy">privacy notice</Link>.
      </p>
    </div>
  );
}
