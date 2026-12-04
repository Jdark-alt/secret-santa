# Product brief

## One-page PRD

**Problem.** Office Secret Santa runs on paper slips, spreadsheets and group chats. Someone draws their own name, the organiser knows every pairing, wishlists get lost, and nobody knows who's actually bought anything until the party.

**Who.** Everyone at the company with a work email. Two roles: **organisers** (set up a group, invite people, run the draw) and **participants** (join, add a wishlist, find their person, buy, give).

**Goals.**
1. A smooth, fun experience: a group set up in two minutes; the reveal feels like opening a present.
2. A real product with 100+ users and honest analytics, usable as a PM portfolio piece.

**Non-goals.** Payments, gift shopping/links to retailers, email marketing, cross-company groups, mobile app stores.

**Principles.** Fair and secret by construction (the server draws; nobody, organiser included, sees pairings). Private by default (no stored emails, anonymous analytics, one-click delete). No nagging (no proactive email).

**Phase 1 scope (built).** Passwordless sign-in · groups with budget, dates, capacity and exclusions · link, email and open-to-all invites · server-side draw (manual or on a date) · gift reveal · wishlists · gift status (unwrapped → bought → given → received) and nudges · auto-close and final reveal · in-app notifications · personal dashboard (counts only) · device management · data export/delete · satisfaction pulse · admin analytics and account tools.

**Later ideas.** Anonymous Santa↔giftee questions ("what size?"), opt-in single reminder email, Slack/Teams share card, organiser templates for repeat years, a "thank-you note" after the reveal.

## Success metrics

All are on **Admin → Analytics**, computed from pseudonymous events (opted-out people are excluded by design).

| Metric | Definition | Where it comes from | Target (first season) |
| --- | --- | --- | --- |
| **Reach** | People who completed sign-in | `sign_in_completed` users | 100+ |
| **Activation** | New users who created or joined a group within 24h of first sign-in ÷ new users | `sign_in_completed{is_new}` then `group_created` / `group_joined` | ≥ 70% |
| **Invite conversion** | Email invites accepted ÷ sent; plus joins via link and open groups | `app.invites`, `group_joined{via}` | ≥ 60% of email invites |
| **Draw completion** | Groups drawn ÷ groups with ≥3 participants | `groups.drawn_or_later` ÷ `eligible_for_draw` | ≥ 90% |
| **Gift completion** | Assignments marked given (and received) ÷ assignments | `app.assignments` timestamps | ≥ 80% given |
| **7-day return** | Of people first seen ≥7 days ago, share who opened the app again 7+ days later | `session_started` | ≥ 50% (the exchange pulls people back) |
| **Satisfaction** | Average 1–5 pulse after the exchange; response count | `feedback_submitted`, `app.feedback` | ≥ 4.3, ≥ 30% response |
| **Engagement** | Daily active (distinct IDs per day, 30 days); device mix | any event; `session_started{device_type}` | — (watch the shape) |

Guardrails: sign-in code delivery problems (support questions), draw failures (organiser reports, and `draw_failed` in the keep-alive log), deletion requests, opt-out rate (Admin → users).

## Event catalogue

Server events are recorded inside the database function that performed the action, so they can't be faked or double-counted from the browser. Client events go through `public.track`, which accepts only the names below and keeps only short, simple property values. No event ever holds a name, email, wishlist, message, group name or pairing.

| Event | Source | Properties | Fires when |
| --- | --- | --- | --- |
| `sign_in_completed` | server | `is_new` | Code verified |
| `session_started` | server | `device_type` (mobile/tablet/desktop) | App opened (≤ once per 30 min per device) |
| `onboarding_completed` | server | `has_department` | Name/consent screen finished |
| `group_created` | server | `has_department`, `has_budget`, `has_draw_date`, `open_to_all`, … | Group created |
| `invite_sent` | server / client | `channel` (email/link), `count` or `method` (copy/share) | Invites emailed, or link copied/shared |
| `invite_accepted` | server | `channel` (link/email/open) | Someone joins from an invite |
| `group_joined` | server | `via` (link/email/open) | Someone joins a group |
| `draw_completed` | server | `size`, `method`, `redraw`, `exclusions`, `trigger` (manual/schedule) | Draw succeeds |
| `reveal_viewed` | server | — | First unwrap of your match |
| `gift_marked_purchased` | server | `implied` (if skipped straight to given) | Marked bought |
| `gift_marked_given` / `gift_marked_received` | server | — | Marked given / received |
| `group_completed` | server | `size` | Exchange closed (manually or auto) |
| `feedback_submitted` | server | `rating` | Pulse answered |
| `dashboard_viewed` | server | `in_a_group` | Dashboard opened |
| `dashboard_filtered` | client | `filter`, `value` (search text never sent) | Dashboard filter used |
| `onboarding_viewed`, `privacy_viewed`, `pulse_dismissed` | client | — | Screen viewed / pulse skipped |
| `profile_preferences_saved` | client | `has_wishlist`, `remote` | Profile saved |

Adding an event: add it to the relevant function (server) or the allow-list in `public.track` (client), add it to the funnel list in `admin_analytics` if it's a funnel step, and update this table.

## Experiment / iteration template

Copy for each change you make during the season:

```
### [Short name]  —  [date]
Observation:   What the data or users showed (metric, number, quote).
Hypothesis:    If we [change], then [metric] will [move] because [reason].
Change:        What shipped (commit/PR link).
Metric:        Primary metric + guardrail.
Read after:    [N days] or [N groups], whichever is later.
Result:        Before → after, with counts (small numbers: say so).
Decision:      Keep / revert / iterate. What we learned.
```

With ~100–300 users there's no room for A/B tests; changes are sequential before/after comparisons. Be explicit about small samples and seasonality (activity naturally peaks around draw and exchange dates).

## Open questions

| Question | Current default | Owner |
| --- | --- | --- |
| Who owns production Supabase? | Company Supabase org, 2 admins (recommended) | IT / you |
| Is GitHub Pages approved; which subdomain? | `*.github.io` until approved | IT |
| Sending domain for codes and invites (deliverability) | Resend/Brevo with a company subdomain + SPF/DKIM | IT |
| Who sees the final reveal? | Group members, after close | Product (you) |
| Can people be in several groups? | Yes | Product (you), confirmed by default |
| Privacy notice wording and contact | Plain-language page in the app; contact via `VITE_PRIVACY_CONTACT` | Legal/HR |
