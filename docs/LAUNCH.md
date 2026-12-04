# Launch plan: from personal build to company app

The build phase uses personal accounts (GitHub, Supabase, email) and test addresses. Real colleagues only arrive once production is on accounts the company is comfortable with. Because nothing is hardcoded, the move is configuration, not code.

## 1. Questions for IT / security (send before the pilot)

Pasteable summary:

> I've built a small internal Secret Santa app. Front end on GitHub Pages, data in a Supabase (Postgres) project in **[region]**. Sign-in is a one-time code to a work email address. We store **no email addresses**: only a keyed one-way hash to recognise returning people, plus the display name they choose. No third-party scripts, trackers or cookies; usage analytics are anonymous and stored in our own database, with an opt-out. People can download or delete all their data in the app. Code and data-handling notes: [repo link].

Questions:

1. **Hosting**: OK to use GitHub Pages under a company GitHub org? A company subdomain (e.g. `santa.company.com`, a CNAME to Pages)?
2. **Database ownership**: who should own the production Supabase project? A company Supabase org with 2 admins is the recommendation, so it never depends on one person's account.
3. **Email**: can we send sign-in codes from a company subdomain (e.g. `santa@mail.company.com`) through Resend or Brevo? IT would add SPF/DKIM records. Or should we allowlist a sender in the mail filter?
4. **Data region and retention**: is [region] acceptable? Any retention requirement beyond "delete after the season if asked"?
5. **Privacy notice**: does the in-app Privacy page need review by legal/HR? Who is the privacy contact (`VITE_PRIVACY_CONTACT`)?
6. **Leavers**: is deactivation by an app admin enough, or do they want a periodic check?

## 2. Move to production

1. Create the company GitHub repo (or transfer this one) and the company Supabase project.
2. Follow [SETUP.md](SETUP.md) against them, with:
   - a **new** `EMAIL_HASH_PEPPER` (prod accounts are separate from dev; store it in the company password manager),
   - `ALLOWED_EMAIL_DOMAINS` = the company domains,
   - `ADMIN_EMAILS` = you plus one backup admin,
   - `EMAIL_PROVIDER=resend|brevo`, `DEV_ECHO_CODES=false`,
   - `APP_URL` = the final URL.
3. Custom domain (if approved): add it in **Pages settings**, set `APP_URL` and `ALLOWED_ORIGINS` to match.
4. Backups and keep-alive secrets/variables in the new repo; run each once by hand.
5. Smoke test with two real colleagues.
6. Keep the dev project for testing changes before they reach prod.

## 3. Pilot (1–2 weeks before the season)

- **Who**: one or two teams, 20–40 people, with a friendly organiser each.
- **Watch**: code email delivery time and junk-folder rate (ask!), activation, invite conversion, any draw failures, support questions.
- **Ask**: the in-app pulse plus a 5-minute chat with each organiser.
- **Exit criteria**: codes arrive within a minute for nearly everyone; no privacy surprises; organisers could set up a group without help.

## 4. Announcement

Short message for Slack/Teams/newsletter:

> 🎁 **Secret Santa, sorted.** Start a gift exchange for your team in two minutes: set a budget and date, share a link, and the app draws names fairly and secretly. Nobody (not even the organiser) can see who has whom. Add a wishlist so your Santa gets it right.
>
> Sign in with your work email: **[link]**
>
> It's an internal side project: no ads, no trackers, and we never store your email address. Questions → [contact].

## 5. FAQ (for the announcement or the intranet)

**Who can see who I'm buying for?** Only you. Organisers see counts (how many have unwrapped, bought, given), never pairings. Everyone in the group sees the full chain only after the exchange closes.

**Why do I need a code every time?** You don't: once signed in, a device stays signed in for about a year.

**The code didn't arrive.** Check junk. Codes can take a minute. You can resend after 30 seconds.

**Can I be in more than one group?** Yes.

**Someone dropped out after the draw.** The organiser will see a prompt to re-draw.

**What do you store about me?** A scrambled version of your email (we can't turn it back), the name and wishlist you enter, your groups and gift progress, and anonymous usage counts you can switch off. **Settings → Download my data** shows all of it.

**How do I delete everything?** **Settings → Delete my data**. It's immediate and includes analytics.

**Do I get emails?** Only sign-in codes and invites someone sends you. Everything else is shown in the app.

## 6. After the season

- Read the metrics (see [PRODUCT.md](PRODUCT.md)) and write the retro.
- Leave the app up or pause it; the keep-alive can be disabled in Actions.
- Optionally, run **Admin → Accounts** clean-up or announce a data clear-out date.
