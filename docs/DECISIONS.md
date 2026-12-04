# Decision log

Short records of the choices that shape the app, so a later reader (or interviewer) can see what was decided, why, and what would change it. Newest at the bottom. Items marked **default** answer an open question with a sensible choice that is easy to reverse; confirm or overturn them.

| # | Decision | Why | Revisit if |
| --- | --- | --- | --- |
| 1 | **Static front end on GitHub Pages; Supabase free plan for data.** | No servers to run, no card, deploys from `main` by Actions. | IT won't approve Pages, or usage outgrows the free plan. |
| 2 | **Nothing configurable is hardcoded.** URL, keys, domains, base path, app name and currency come from env / Actions variables; secrets live only in Supabase and Actions secrets. | Moving from the personal dev setup to the company setup is a config change, not a code change. | — |
| 3 | **Browser talks only to database functions.** All tables are in a private `app` schema the API doesn't expose, with row-level security on and no policies. The browser calls `SECURITY DEFINER` functions in `public`, each of which checks the session and membership. | One narrow, testable surface. A leaked anon key can't read a table. Pairings can't leak through an over-broad query. | — |
| 4 | **Own passwordless auth instead of Supabase Auth.** 6-digit email code → opaque session token. | Supabase Auth stores the email address in plain text; the brief says store only a hash. | Supabase adds hashed-identifier auth. |
| 5 | **Emails stored only as a peppered HMAC-SHA256.** Normalised (lower-case, `+tag` removed) before hashing; the pepper lives only in Edge Function secrets. | A database dump can't be turned back into a staff list, even by brute-forcing the company's address pattern, without the pepper. | — |
| 6 | **Changing the pepper orphans every account.** Treated as permanent; kept in a password manager. | Inherent to #5. | Never rotate casually. A rotation would need everyone to sign in again and re-link. |
| 7 | **Codes, not magic links.** | Work mail scanners often "click" links and burn them; codes work across devices (read on phone, type on laptop). | — |
| 8 | **Session token in `localStorage`, not a cookie.** One-year sliding expiry, extended on every app open; stored hashed. | Pages and the API are different origins, so a cookie would need third-party cookie support. The only things readable from storage are the token and nothing personal. Strict CSP and no third-party scripts limit XSS risk. Revocation is immediate because every call checks the session table. | The app moves to a same-origin host. |
| 9 | **Invite emails sent and forgotten.** Only a hash of the invite token is stored; the address is not. | Brief: email used only as a membership check. | — |
| 10 | **The draw is a database function, in one transaction.** Uniform random single cycle (Sattolo with rejection sampling and crypto randomness), falling back to a search when exclusions make that unlikely, then to any derangement, else a clear "impossible" error. | Pairings are never computed or seen by the browser; nobody, including the organiser, can see who has whom. Fair and testable (bias test in `tests/db/draw.test.ts`). | — |
| 11 | **Dashboard shows counts only.** | Brief. | — |
| 12 | **Own `events` table for analytics, not PostHog / GA.** Keyed by a random analytics ID. Most events are written by the server inside the action that caused them; the browser may send a short allow-list. | No third-party scripts, no extra consent surface, no cookies, events can't be faked into the funnel, and opt-out/delete is one SQL statement. | We need session replay or heavy segmentation. |
| 13 | **Opt-out deletes past events and rotates the analytics ID.** | Opt-out should mean "forget me", not just "stop". | — |
| 14 | **Hash routing (`#/g/…`) and base path `./`.** | Works on a Pages sub-path and a custom domain without server rewrites. | — |
| 15 | **Sign-in rate limits are generous per IP (300/h) and tight per address (5 / 15 min).** | A whole office shares one IP. Per-address limits stop code-guessing and inbox flooding; 5 attempts per code, 10 minute expiry. | Abuse is seen. All limits are env-configurable. |
| 16 | **Keep-alive runs the scheduler.** The daily Action calls `ping()`, which runs automatic draws, auto-close and housekeeping at most once an hour. | Free projects pause after a week idle and pg_cron isn't guaranteed; one mechanism does both. | Paid plan → use pg_cron. |
| 17 | **Backups: weekly, data-only, encrypted, 30 days.** Short-lived tables skipped. No email addresses exist to leak. | Free plan has no backups. | — |
| 18 | **Deletion is real deletion.** User row, memberships, wishlist, analytics events gone; a tombstone (user ID + time only) lets deletions be re-applied after a restore. Pairings in a drawn group are removed and the organiser is told a re-draw is needed without being told who left. | Brief: delete all data, analytics included. | — |
| 19 | **Multiple groups per person — default.** | Teams and friend circles overlap; nothing in the design breaks. | Product wants "one company-wide exchange". |
| 20 | **Final reveal visible to group members only — default.** Shown once the organiser completes the exchange (or 7 days after the exchange date). | Fun moment without broadcasting. | Organisers want it hidden or company-wide. |
| 21 | **Budget is shown, not enforced — default.** | We have no way to check spend, and pretending would be odd. | — |
| 22 | **Groups auto-close 7 days after the exchange date — default.** | Gets the reveal and completion metric without relying on organisers. | — |
| 23 | **Dates are calendar dates, interpreted in UTC — default.** Automatic draws run on the first scheduler pass on/after the draw date. | Simple, predictable. | Offices in very different time zones complain. |
| 24 | **No proactive email.** Notifications are in-app only. | Brief. Avoids becoming "another sender" IT has to whitelist. | Users miss draws; consider an opt-in single reminder. |
| 25 | **Fonts self-hosted; no CDN.** | Privacy and IT-friendliness: the app calls only its own origin and the Supabase project. | — |
