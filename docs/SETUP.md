# Setup guide: Supabase, Google sign-in and GitHub Pages

From zero to a live app on your own accounts. About 45 minutes, no credit card, no domain, no email service.

You'll create three things and connect them:

| Piece | Where | What it holds |
| --- | --- | --- |
| **Supabase project** | supabase.com | The database and the small server functions |
| **Google sign-in client** | console.cloud.google.com | Lets colleagues sign in with their work Google account |
| **GitHub Pages site** | this repo | The website people open |

### Cost and account safety

- **Use your personal accounts** for GitHub, Supabase and Google Cloud, not your work Google account. Your work account is only used to *sign in to the app* and as an admin address in a setting.
- **Never add a payment card** anywhere. Without one, nothing can bill you: Supabase's free plan restricts a project that goes over its limits instead of charging, and Google Cloud doesn't need billing for sign-in. If Google Cloud offers a "free trial" or asks you to activate billing, dismiss it.
- **Keep the repo public.** On a free GitHub account, Pages only works for public repos, and Actions minutes are unlimited for public repos. The repo contains no secrets, keys or company details. All of those live in Supabase secrets and GitHub settings.
- **Email stays off.** Nothing is sent from your name or your company's domain.

Keep a password manager open: you'll create a few values worth saving (marked 🔐).

---

## Step 1 · Create the Supabase project

1. Go to [supabase.com](https://supabase.com) → **Start your project** → sign in with GitHub (fine to use your personal GitHub).
2. **New project**:
   - Name: `secret-santa`
   - Database password: generate a strong one → 🔐 save it.
   - Region: the one closest to your office.
3. Wait a minute for it to finish, then note two values:
   - **Project URL**: shown on the project's home page (e.g. `https://abcdefghijk.supabase.co`). The part before `.supabase.co` is the **project ref**.
   - **Publishable key** (or the legacy **anon** key): **Project Settings → API Keys**. This one is meant to be public.

> ⚠️ Never copy the **secret** / **service_role** key anywhere in this repo or into GitHub variables. The server functions get it automatically.

Don't connect Supabase's own "GitHub integration" (Project Settings → Integrations): this repo deploys the backend with its own Action instead (step 6).

## Step 2 · Create the Google sign-in client

1. Open [console.cloud.google.com](https://console.cloud.google.com). Your personal Google account is fine.
2. Create a project (top bar → project picker → **New project**), e.g. `secret-santa`.
3. Go to **Google Auth Platform** (search for it in the top bar) → **Get started**:
   - App name: `Secret Santa`; support email: yours.
   - Audience: **External** (Internal is only offered when the project lives inside your company's Workspace organisation).
   - Contact email: yours → **Create**.
4. **Audience** → **Publish app** → confirm. Until you do this, only listed test users can sign in. The app only asks for basic sign-in information (name and email), which Google doesn't need to review.
5. **Clients** → **Create client**:
   - Application type: **Web application**, name `Secret Santa web`.
   - **Authorised redirect URIs** → add your site address exactly as GitHub Pages shows it (step 5), with the trailing slash, e.g. `https://your-github-username.github.io/secret-SAnta/`.
     You can come back and add it after step 5. If you later use a custom domain, add that too.
   - **Create**, then copy the **Client ID** (`…apps.googleusercontent.com`). No client secret is needed.

**Test early:** once the site is live, sign in with your own work account. If you see "Access blocked: this app is not approved by your organisation", your company's Workspace admin restricts outside apps. They can allow it in the Admin console (**Security → Access and data control → API controls → Manage third-party app access**) by trusting your Client ID. Most companies allow basic "Sign in with Google" by default.

## Step 3 · Push the database and functions

From the repo folder on your computer (needs Node.js; `npx` downloads the Supabase CLI on the fly):

```bash
npx supabase login
```

```bash
npx supabase link --project-ref YOUR_PROJECT_REF
```

```bash
npx supabase db push
```

This creates the tables, access rules and API functions from `supabase/migrations/`.

Now the server settings. First generate the **email pepper**, the secret key used to scramble email addresses, and 🔐 save it. **If it ever changes, everyone becomes a new user**, so treat it as permanent.

```bash
openssl rand -base64 48
```

```bash
npx supabase secrets set \
  EMAIL_HASH_PEPPER='paste-the-random-string' \
  ALLOWED_EMAIL_DOMAINS='yourcompany.com' \
  ADMIN_EMAILS='you@yourcompany.com' \
  GOOGLE_CLIENT_ID='1234567890-abc.apps.googleusercontent.com' \
  APP_URL='https://your-github-username.github.io/secret-SAnta/'
```

```bash
npx supabase functions deploy
```

| Setting | Meaning |
| --- | --- |
| `EMAIL_HASH_PEPPER` | Secret key for scrambling emails. ≥32 random characters. Never change it. |
| `ALLOWED_EMAIL_DOMAINS` | Your company's Google Workspace domain(s), comma-separated, e.g. `acme.com,acme.co.uk`. Only Workspace accounts on these domains can sign in. |
| `ADMIN_EMAILS` | Who gets the Admin page. Applied at each sign-in. |
| `GOOGLE_CLIENT_ID` | From step 2. |
| `APP_URL` | Your site address (used to allow the site to call the functions). |
| `ALLOWED_ORIGINS` | Optional extra site addresses allowed to call the functions. |

You can run `npx supabase secrets set` again any time; changes apply on the next request.

<details>
<summary>Optional: email sign-in codes and email invites (needs a domain)</summary>

Off by default. If you later get a domain you can send from, verify it with [Resend](https://resend.com) or [Brevo](https://www.brevo.com) and set
`EMAIL_PROVIDER` (`resend` or `brevo`), `EMAIL_API_KEY` and `EMAIL_FROM` (e.g. `Secret Santa <santa@yourdomain.com>`) as secrets, plus the GitHub variable `VITE_EMAIL_ENABLED=true`. Email codes then appear as an alternative on the sign-in page, and organisers can email invites.
Never set `EMAIL_PROVIDER=log` or `DEV_ECHO_CODES=true` on a real project: those show codes on screen and are for local development only.
</details>

## Step 4 · Tell GitHub the public settings

In this GitHub repo: **Settings → Secrets and variables → Actions → Variables tab → New repository variable**. Add:

| Variable | Value |
| --- | --- |
| `VITE_SUPABASE_URL` | Project URL from step 1 |
| `VITE_SUPABASE_ANON_KEY` | Publishable / anon key from step 1 |
| `VITE_ALLOWED_EMAIL_DOMAINS` | Same as `ALLOWED_EMAIL_DOMAINS` |
| `VITE_GOOGLE_CLIENT_ID` | Client ID from step 2 |
| optional `VITE_DEFAULT_CURRENCY` | e.g. `GBP`, `USD`, `EUR` |
| optional `VITE_PRIVACY_CONTACT` | Who to ask about privacy, e.g. `Jo Bloggs` |

These are **variables**, not secrets: they end up in the public website, which is fine for all of them.

## Step 5 · Turn on GitHub Pages

1. **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. The site deploys from the `main` branch. Merge the work into `main` (or ask Claude to push it there).
3. Watch **Actions → CI and deploy**. When it's green, **Settings → Pages** shows your address, e.g. `https://your-github-username.github.io/secret-SAnta/`.
4. Make sure that exact address is in Google's **Authorised redirect URIs** (step 2) and in `APP_URL` (step 3).

## Step 6 · Turn on the safety nets

The free Supabase plan pauses a project after a week with no activity and has no backups, so the repo includes Actions for both.

- **Keep-alive**: works automatically once step 4 is done (it pings the app daily, which also runs automatic draws and auto-closing). Run it once by hand: **Actions → Keep-alive → Run workflow**.
- **Weekly backups**: add two **secrets** (**Secrets** tab, same page as step 4), then run **Actions → Backup** once:
  - `SUPABASE_DB_URL`: in Supabase, **Connect** → **Session pooler** connection string, with your database password filled in. (Use the session pooler: the direct connection doesn't work from GitHub.)
  - `BACKUP_PASSPHRASE`: a long random string → 🔐 save it, or the backups can't be opened.
- **Deploy backend from GitHub** (optional, saves using your laptop for future database changes):
  - secrets `SUPABASE_ACCESS_TOKEN` (Supabase → avatar → **Account preferences → Access tokens**) and `SUPABASE_DB_PASSWORD`,
  - variable `SUPABASE_PROJECT_REF`,
  - then **Actions → Deploy backend → Run workflow** and type the project ref to confirm.

## Step 7 · Smoke test

1. Open the site → **Sign in with Google** → pick your work account. You should land on "Let's get you set up" with your name filled in.
2. Try a personal Gmail account: it should be refused with a clear message.
3. Create a group and open the invite link in a private window. Sign in there with a second work account (or ask a colleague) and join.
4. With three people in, draw names, unwrap, mark gifts, then check **Company** and **Admin**.

## Your 🔐 list

- Supabase database password
- `EMAIL_HASH_PEPPER` (never change it)
- `BACKUP_PASSPHRASE`
- Google Cloud and Supabase logins (your own accounts own production)

## Local development

No accounts needed. `scripts/local-stack.mjs` runs the database, the real server functions and a stand-in Google page on your machine. See the README.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Google says **redirect_uri_mismatch** | The site address in Google's Authorised redirect URIs doesn't match exactly (check `https`, the repo name's capitals and the trailing `/`). |
| Google says **Access blocked** / app not approved | Your Workspace admin restricts third-party apps: see the note in step 2. |
| "Please sign in with your company Google Workspace account" | The person picked a personal Google account, or `ALLOWED_EMAIL_DOMAINS` doesn't list their domain. |
| "This site is not allowed to call the API" | `APP_URL` (or `ALLOWED_ORIGINS`) doesn't match the site address. |
| Site shows "Almost there: backend not configured" | A `VITE_` variable is missing; add it and re-run **CI and deploy**. |
| Sign-in suddenly fails for everyone | Project paused: restore it in Supabase, then run Keep-alive. |
