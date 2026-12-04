# Setup: from zero to a working dev deployment

This gets you a personal **dev** environment: your GitHub account, your Supabase project, test email addresses. The company **production** environment is the same steps on fresh accounts; see [LAUNCH.md](LAUNCH.md).

Time: about 30–45 minutes. Nothing here needs a credit card.

## 1. Create the Supabase project

1. Sign in at [supabase.com](https://supabase.com) with your **personal** GitHub login.
2. **New project** → pick a name (e.g. `secret-santa-dev`), a strong database password (save it in your password manager), and the region closest to your colleagues.
3. When it's ready, note from **Project Settings**:
   - **Project ref**: the `abcdefgh…` part of `https://abcdefgh….supabase.co`.
   - **API keys**: the **publishable** key (`sb_publishable_…`) or the legacy **anon** key. Either works. This one is public.
   - Never copy the **secret** / **service_role** key anywhere in this repo.

## 2. Push the database and functions

Install nothing globally: `npx supabase` works. From the repo root:

```bash
npx supabase login
```

```bash
npx supabase link --project-ref YOUR_PROJECT_REF
```

```bash
npx supabase db push
```

This applies everything in `supabase/migrations/`: tables in the private `app` schema, row-level security, and the API functions.

Now set the Edge Function secrets. Generate the pepper once and **store it in your password manager**: if it ever changes, every returning user looks like a new account.

```bash
openssl rand -base64 48
```

```bash
npx supabase secrets set \
  EMAIL_HASH_PEPPER='paste-the-random-string' \
  ALLOWED_EMAIL_DOMAINS='yourpersonaldomain.com' \
  ADMIN_EMAILS='you@yourpersonaldomain.com' \
  APP_URL='https://YOUR_GITHUB_USERNAME.github.io/YOUR_REPO/' \
  ALLOWED_ORIGINS='http://localhost:5173' \
  EMAIL_PROVIDER='log' \
  DEV_ECHO_CODES='true'
```

```bash
npx supabase functions deploy
```

With `EMAIL_PROVIDER=log` and `DEV_ECHO_CODES=true`, codes are shown on screen instead of emailed, which is handy while building with made-up addresses. **Turn both off before anyone else uses it** (step 5).

| Secret | Meaning |
| --- | --- |
| `EMAIL_HASH_PEPPER` | Secret key for hashing emails. ≥32 random characters. Never change it. |
| `ALLOWED_EMAIL_DOMAINS` | Comma-separated domains that may sign in, e.g. `acme.com,acme.co.uk`. Exact match. |
| `ADMIN_EMAILS` | Comma-separated platform admins. Applied at each sign-in. |
| `APP_URL` | The public site URL (used in invite emails and for CORS). |
| `ALLOWED_ORIGINS` | Extra origins allowed to call the functions, e.g. `http://localhost:5173`. |
| `EMAIL_PROVIDER` | `log`, `resend` or `brevo`. |
| `EMAIL_API_KEY` / `EMAIL_FROM` | Provider API key and sender, e.g. `Secret Santa <santa@yourdomain.com>`. |
| `APP_NAME` | Optional, shown in emails. |
| `CODE_LIMIT_PER_IP_HOUR` / `CODE_LIMIT_GLOBAL_HOUR` | Optional sign-in code rate limits (defaults 300 / 1000). |

## 3. Publish the front end on GitHub Pages

1. In the GitHub repo: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. **Settings → Secrets and variables → Actions → Variables** → add:
   - `VITE_SUPABASE_URL` = `https://YOUR_PROJECT_REF.supabase.co`
   - `VITE_SUPABASE_ANON_KEY` = the publishable/anon key
   - `VITE_ALLOWED_EMAIL_DOMAINS` = same as `ALLOWED_EMAIL_DOMAINS` (just a hint on the sign-in screen; the server does the real check)
   - optional: `VITE_APP_NAME`, `VITE_DEFAULT_CURRENCY` (e.g. `GBP`), `VITE_PRIVACY_CONTACT`, `VITE_BASE_PATH`
3. Push to `main` (or run **CI and deploy** from the Actions tab). The site appears at `https://YOUR_GITHUB_USERNAME.github.io/YOUR_REPO/`.

`VITE_BASE_PATH` defaults to `./`, which works on both a project sub-path and a custom domain, so you usually don't need it.

## 4. Turn on the free-plan safety nets

- **Keep-alive** runs by itself once the variables above exist (daily ping). Run it once by hand from the Actions tab to check it's green.
- **Backups**: add two **secrets** and run **Backup** once by hand:
  - `SUPABASE_DB_URL`: in Supabase, **Connect → Session pooler** connection string (the direct one is IPv6-only and won't work from GitHub).
  - `BACKUP_PASSPHRASE`: a long random string, also saved in your password manager.
- **Backend deploys from Actions** (optional): secrets `SUPABASE_ACCESS_TOKEN` (Supabase **Account → Access tokens**) and `SUPABASE_DB_PASSWORD`, and the variable `SUPABASE_PROJECT_REF`. Then **Deploy backend** applies migrations and functions without your laptop.

## 5. Real email

Supabase's built-in email is for testing only and is heavily rate-limited, so this app sends its own through a free provider. Neither needs a card on the free plan (check the current terms when you sign up):

| Provider | Free tier (at time of writing) | Notes |
| --- | --- | --- |
| [Resend](https://resend.com) | ~3,000/month, 100/day | Needs a verified sending domain to email anyone but yourself. |
| [Brevo](https://www.brevo.com) | ~300/day | Can verify a single sender address, but a free-mail sender (gmail etc.) is likely to land in junk at a company. |

For the pilot you'll want a sender on a domain IT is happy with (see [LAUNCH.md](LAUNCH.md)). Then:

```bash
npx supabase secrets set EMAIL_PROVIDER='resend' EMAIL_API_KEY='re_…' EMAIL_FROM='Secret Santa <santa@yourdomain.com>' DEV_ECHO_CODES='false'
```

Secrets apply on the next function invocation; no redeploy needed.

## 6. Smoke test

1. Open the site, sign in with an allowed address and enter the code.
2. Try an address on another domain: it should be refused with a clear message.
3. Create a group, open the invite link in a private window, sign in as a second test address, join.
4. With three people in, draw, unwrap, mark gifts, and check the dashboard and **Admin** (signed in as an `ADMIN_EMAILS` address).

## Local development

See the README: `scripts/local-stack.mjs` runs the migrations, the real Edge Functions and a local API stand-in against any Postgres, so you can develop without touching your Supabase project.
