import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestDb, groupWith, inDays, sha256 } from './harness';

let db: TestDb;
beforeAll(async () => {
  db = await TestDb.create();
});
afterAll(async () => db?.close());

describe('sign-in', () => {
  const verify = (email: string, code: string, token = randomBytes(32).toString('base64url')) =>
    db.call(
      'auth_verify_code',
      { p_email_hash: sha256(email), p_code_hash: sha256(code), p_token_hash: sha256(token), p_device: 'Phone', p_is_admin: false },
      'service_role',
    );

  it('locks a code after five wrong attempts', async () => {
    const email = 'lock@test.example';
    await db.call('auth_store_code', { p_email_hash: sha256(email), p_code_hash: sha256('111111') }, 'service_role');
    for (let i = 0; i < 5; i++) expect(await verify(email, '000000')).toMatchObject({ ok: false, error: 'invalid_code' });
    expect(await verify(email, '111111')).toMatchObject({ ok: false, error: 'too_many_attempts' });
  });

  it('a code works once, and a new code replaces the old one', async () => {
    const email = 'once@test.example';
    await db.call('auth_store_code', { p_email_hash: sha256(email), p_code_hash: sha256('222222') }, 'service_role');
    await db.call('auth_store_code', { p_email_hash: sha256(email), p_code_hash: sha256('333333') }, 'service_role');
    expect(await verify(email, '222222')).toMatchObject({ ok: false });
    expect(await verify(email, '333333')).toMatchObject({ ok: true, is_new: true });
    expect(await verify(email, '333333')).toMatchObject({ ok: false, error: 'code_expired' });
  });

  it('expired codes are rejected', async () => {
    const email = 'late@test.example';
    await db.call('auth_store_code', { p_email_hash: sha256(email), p_code_hash: sha256('444444') }, 'service_role');
    await db.sql(`update app.auth_codes set expires_at = now() - interval '1 second' where email_hash = $1`, [sha256(email)]);
    expect(await verify(email, '444444')).toMatchObject({ ok: false, error: 'code_expired' });
  });

  it('the same email on a second device reconnects to the same account', async () => {
    const phone = await db.signIn('multi@test.example', { name: 'Multi' });
    const laptop = await db.signIn('multi@test.example');
    expect(await db.userId(phone)).toBe(await db.userId(laptop));
    const devices = await db.call('sessions_list', { p_session: laptop });
    expect(devices).toHaveLength(2);
    expect(devices.filter((d: { is_current: boolean }) => d.is_current)).toHaveLength(1);

    // Sign out the phone from the laptop.
    const phoneRow = devices.find((d: { is_current: boolean }) => !d.is_current);
    await db.call('session_revoke', { p_session: laptop, p_session_id: phoneRow.id });
    await expect(db.call('me', { p_session: phone })).rejects.toMatchObject({ code: 'unauthorised' });

    // Sign out everywhere.
    await db.call('sessions_revoke_all', { p_session: laptop });
    await expect(db.call('me', { p_session: laptop })).rejects.toMatchObject({ code: 'unauthorised' });
  });

  it('Google sign-in uses each nonce once and reaches the same account', async () => {
    const google = (email: string, nonce: string, token = randomBytes(32).toString('base64url')) =>
      db.call(
        'auth_google_sign_in',
        { p_email_hash: sha256(email), p_nonce_hash: sha256(nonce), p_token_hash: sha256(token), p_device: 'Laptop', p_is_admin: false },
        'service_role',
      ).then((r) => ({ ...r, token }));
    const codeSession = await db.signIn('google@test.example', { name: 'Gee' });
    const first = await google('google@test.example', 'nonce-1');
    expect(first).toMatchObject({ ok: true, is_new: false });
    expect(await db.userId(first.token)).toBe(await db.userId(codeSession));
    // Replaying the same ID token (same nonce) is refused.
    expect(await google('google@test.example', 'nonce-1')).toMatchObject({ ok: false, error: 'invalid_token' });
    expect(await google('newbie@test.example', 'nonce-2')).toMatchObject({ ok: true, is_new: true });
    const [{ method }] = await db.sql(
      `select props->>'method' as method from app.events where name = 'sign_in_completed' order by created_at desc limit 1`,
    );
    expect(method).toBe('google');
  });

  it('opening the app extends the session by about a year', async () => {
    const t = await db.signIn('touch@test.example');
    await db.sql(`update app.sessions set expires_at = now() + interval '2 days' where token_hash = $1`, [sha256(t)]);
    await db.call('session_touch', { p_session: t, p_device_type: 'mobile', p_device_label: 'iPhone · Safari' });
    const [row] = await db.sql(`select expires_at > now() + interval '390 days' as ok, device_label from app.sessions where token_hash = $1`, [sha256(t)]);
    expect(row).toEqual({ ok: true, device_label: 'iPhone · Safari' });
  });

  it('deactivated accounts cannot sign in or use old sessions', async () => {
    const admin = await db.signIn('boss@test.example', { admin: true });
    const leaver = await db.signIn('leaver@test.example');
    const res = await db.call('admin_account', { p_session: admin, p_email_hash: sha256('leaver@test.example'), p_action: 'deactivate' }, 'service_role');
    expect(res).toMatchObject({ ok: true, deactivated: true, active_sessions: 0 });
    await expect(db.call('me', { p_session: leaver })).rejects.toMatchObject({ code: 'unauthorised' });
    await expect(db.signIn('leaver@test.example')).rejects.toThrow(/deactivated/);
  });
});

describe('groups and invites', () => {
  it('validates group details', async () => {
    const t = await db.signIn('v@test.example');
    await expect(db.call('group_create', { p_session: t, p_data: { name: '', exchange_date: inDays(3) } })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(db.call('group_create', { p_session: t, p_data: { name: 'Past', exchange_date: inDays(-1) } })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      db.call('group_create', { p_session: t, p_data: { name: 'Late draw', exchange_date: inDays(3), draw_date: inDays(5) } }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      db.call('group_create', { p_session: t, p_data: { name: 'Budget', exchange_date: inDays(3), budget_min: 20, budget_max: 10 } }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(db.call('group_create', { p_session: t, p_data: { name: 'Bad date', exchange_date: 'soon' } })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('link invites can be disabled and regenerated', async () => {
    const org = await db.signIn('link-org@test.example');
    const joiner = await db.signIn('link-joiner@test.example');
    const { id } = await db.call('group_create', { p_session: org, p_data: { name: 'Links', exchange_date: inDays(9) } });
    const old = (await db.call('group_get', { p_session: org, p_group: id })).group.invite_token;
    expect(old.length).toBeGreaterThanOrEqual(43);

    const preview = await db.call('group_preview', { p_session: joiner, p_kind: 'link', p_token: old });
    expect(preview).toMatchObject({ name: 'Links', members: 1, already_member: false });

    const { invite_token: fresh } = await db.call('group_set_invite_link', { p_session: org, p_group: id, p_enabled: true, p_regenerate: true });
    expect(fresh).not.toBe(old);
    await expect(db.call('group_join', { p_session: joiner, p_kind: 'link', p_token: old })).rejects.toMatchObject({ code: 'invalid_invite' });

    await db.call('group_set_invite_link', { p_session: org, p_group: id, p_enabled: false, p_regenerate: false });
    await expect(db.call('group_join', { p_session: joiner, p_kind: 'link', p_token: fresh })).rejects.toMatchObject({ code: 'invalid_invite' });
  });

  it('email invites are single-use and revocable', async () => {
    const org = await db.signIn('mail-org@test.example');
    const [p1, p2] = await Promise.all([db.signIn('p1@test.example'), db.signIn('p2@test.example')]);
    const { id } = await db.call('group_create', { p_session: org, p_data: { name: 'Mail', exchange_date: inDays(9) } });
    const tokens = ['tok-one-'.padEnd(43, 'a'), 'tok-two-'.padEnd(43, 'b')];
    const res = await db.call('invites_create', { p_session: org, p_group: id, p_token_hashes: tokens.map(sha256) }, 'service_role');
    expect(res).toMatchObject({ created: 2, group_name: 'Mail' });

    await db.call('group_join', { p_session: p1, p_kind: 'email', p_token: tokens[0] });
    await expect(db.call('group_join', { p_session: p2, p_kind: 'email', p_token: tokens[0] })).rejects.toMatchObject({ code: 'invalid_invite' });

    await db.call('invites_revoke_all', { p_session: org, p_group: id });
    await expect(db.call('group_join', { p_session: p2, p_kind: 'email', p_token: tokens[1] })).rejects.toMatchObject({ code: 'invalid_invite' });
    const view = await db.call('group_get', { p_session: org, p_group: id });
    expect(view.organiser).toMatchObject({ invites_pending: 0, invites_accepted: 1 });
  });

  it('respects capacity and sign-up deadline', async () => {
    const org = await db.signIn('cap-org@test.example');
    const ps = await Promise.all([1, 2, 3].map((i) => db.signIn(`cap${i}@test.example`)));
    const id = await groupWith(db, org, ps.slice(0, 2), { max_participants: 3 });
    const token = (await db.call('group_get', { p_session: org, p_group: id })).group.invite_token;
    await expect(db.call('group_join', { p_session: ps[2], p_kind: 'link', p_token: token })).rejects.toMatchObject({ code: 'full' });
  });

  it('groups open to all can be joined from the dashboard', async () => {
    const org = await db.signIn('open-org@test.example');
    const v = await db.signIn('open-viewer@test.example');
    const { id } = await db.call('group_create', { p_session: org, p_data: { name: 'Open house', exchange_date: inDays(9), open_to_all: true } });
    const dash = await db.call('dashboard', { p_session: v });
    expect(dash.groups.find((g: { id: string }) => g.id === id).open_to_all).toBe(true);
    await db.call('group_join', { p_session: v, p_kind: 'open', p_token: id });

    const { id: closed } = await db.call('group_create', { p_session: org, p_data: { name: 'Invite only', exchange_date: inDays(9) } });
    await expect(db.call('group_join', { p_session: v, p_kind: 'open', p_token: closed })).rejects.toMatchObject({ code: 'invalid_invite' });
  });

  it('one person can be in several groups', async () => {
    const t = await db.signIn('busy@test.example');
    const o1 = await db.signIn('o1@test.example');
    const o2 = await db.signIn('o2@test.example');
    await groupWith(db, o1, [t]);
    await groupWith(db, o2, [t]);
    expect(await db.call('groups_mine', { p_session: t })).toHaveLength(2);
  });

  it('the sole organiser leaving hands the role to the next member', async () => {
    const org = await db.signIn('handover-org@test.example');
    const m = await db.signIn('handover-m@test.example');
    const id = await groupWith(db, org, [m]);
    await db.call('group_leave', { p_session: org, p_group: id });
    const view = await db.call('group_get', { p_session: m, p_group: id });
    expect(view.me.role).toBe('organiser');
  });
});

describe('after the draw', () => {
  it('tracks gift status and nudges only people who have not given', async () => {
    const org = await db.signIn('gift-org@test.example');
    const ms = await Promise.all([1, 2, 3].map((i) => db.signIn(`gift${i}@test.example`)));
    const id = await groupWith(db, org, ms);
    await db.call('group_draw', { p_session: org, p_group: id });

    await db.call('gift_mark', { p_session: ms[0], p_group: id, p_what: 'revealed', p_value: true });
    await db.call('gift_mark', { p_session: ms[0], p_group: id, p_what: 'given', p_value: true });
    const v = await db.call('group_get', { p_session: ms[0], p_group: id });
    expect(v.assignment).toMatchObject({ revealed: true, purchased: true, given: true });
    expect(v.progress).toMatchObject({ participants: 4, purchased: 1, given: 1, received: 0 });
    // Giving implies buying, so both funnel steps are recorded.
    const [{ n }] = await db.sql(
      `select count(*)::int n from app.events e join app.users u on u.analytics_id = e.analytics_id
        join app.sessions s on s.user_id = u.id where s.token_hash = $1 and e.name = 'gift_marked_purchased'`,
      [sha256(ms[0])],
    );
    expect(n).toBe(1);

    expect(await db.call('group_nudge', { p_session: org, p_group: id })).toEqual({ nudged: 3 });
    await expect(db.call('group_nudge', { p_session: org, p_group: id })).rejects.toMatchObject({ code: 'rate_limited' });
    const notes = await db.call('notifications_list', { p_session: ms[0] });
    expect(notes.some((n: { kind: string }) => n.kind === 'nudge')).toBe(false);
  });

  it('organisers can close the group from the exchange date', async () => {
    const org = await db.signIn('close-org@test.example');
    const ms = await Promise.all([1, 2].map((i) => db.signIn(`close${i}@test.example`)));
    const id = await groupWith(db, org, ms, { exchange_date: inDays(3) });
    await db.call('group_draw', { p_session: org, p_group: id });
    await expect(db.call('group_complete', { p_session: org, p_group: id })).rejects.toMatchObject({ code: 'too_early' });
    await db.sql(`update app.groups set exchange_date = current_date where id = $1`, [id]);
    await db.call('group_complete', { p_session: org, p_group: id });
    await db.call('feedback_submit', { p_session: ms[0], p_group: id, p_rating: 5 });
    expect((await db.call('group_get', { p_session: ms[0], p_group: id })).my_feedback).toBe(5);
  });

  it('draws automatically on the draw date and counts it in the funnel', async () => {
    const org = await db.signIn('sched-org@test.example');
    const ms = await Promise.all([1, 2].map((i) => db.signIn(`sched${i}@test.example`)));
    const id = await groupWith(db, org, ms, { draw_date: inDays(3) });
    await db.sql(`update app.groups set draw_date = current_date where id = $1`, [id]);
    await db.sql('select app.run_scheduled()');
    expect((await db.call('group_get', { p_session: org, p_group: id })).group.status).toBe('drawn');
    const [{ n }] = await db.sql(
      `select count(*)::int n from app.events e join app.users u on u.analytics_id = e.analytics_id
        where u.id = $1 and e.name = 'draw_completed' and e.props->>'trigger' = 'schedule'`,
      [await db.userId(org)],
    );
    expect(n).toBe(1);
  });

  it('auto-closes a week after the exchange date', async () => {
    const org = await db.signIn('auto-org@test.example');
    const ms = await Promise.all([1, 2].map((i) => db.signIn(`auto${i}@test.example`)));
    const id = await groupWith(db, org, ms);
    await db.call('group_draw', { p_session: org, p_group: id });
    await db.sql(`update app.groups set exchange_date = current_date - 7 where id = $1`, [id]);
    await db.sql('select app.run_scheduled()');
    expect((await db.call('group_get', { p_session: org, p_group: id })).group.status).toBe('completed');
  });
});

describe('data deletion and export', () => {
  it('deleting after the draw flags a re-draw without revealing who left', async () => {
    const org = await db.signIn('del-org@test.example');
    const ms = await Promise.all([1, 2, 3].map((i) => db.signIn(`del${i}@test.example`, { name: `Deleter ${i}` })));
    const id = await groupWith(db, org, ms);
    await db.call('group_draw', { p_session: org, p_group: id });
    const leaverId = await db.userId(ms[0]);
    const aid = (await db.sql('select analytics_id::text from app.users where id = $1', [leaverId]))[0].analytics_id;

    const exported = await db.call('my_data_export', { p_session: ms[0] });
    expect(exported.profile.display_name).toBe('Deleter 1');
    expect(exported.groups[0].you_gift).toBeTruthy();
    expect(exported.analytics_events.length).toBeGreaterThan(0);

    await expect(db.call('my_data_delete', { p_session: ms[0], p_confirm: 'yes' })).rejects.toMatchObject({ code: 'bad_request' });
    await db.call('my_data_delete', { p_session: ms[0], p_confirm: 'DELETE' });

    await expect(db.call('me', { p_session: ms[0] })).rejects.toMatchObject({ code: 'unauthorised' });
    expect(await db.sql('select count(*)::int n from app.events where analytics_id = $1', [aid])).toEqual([{ n: 0 }]);
    expect(await db.sql('select count(*)::int n from app.users where id = $1', [leaverId])).toEqual([{ n: 0 }]);
    expect(await db.sql('select count(*)::int n from app.deletion_tombstones where user_id = $1', [leaverId])).toEqual([{ n: 1 }]);

    const view = await db.call('group_get', { p_session: org, p_group: id });
    expect(view.group.needs_redraw).toBe(true);
    const notes = await db.call('notifications_list', { p_session: org });
    const note = notes.find((n: { kind: string }) => n.kind === 'redraw_needed');
    expect(note.body).not.toContain('Deleter');

    const redo = await db.call('group_draw', { p_session: org, p_group: id });
    expect(redo).toMatchObject({ participants: 3, redraw: true });
  });

  it('opting out of analytics deletes the record and stops tracking', async () => {
    const t = await db.signIn('optout@test.example');
    const [{ analytics_id: before }] = await db.sql('select analytics_id::text from app.users u join app.sessions s on s.user_id = u.id where s.token_hash = $1', [sha256(t)]);
    expect((await db.sql('select count(*)::int n from app.events where analytics_id = $1', [before]))[0].n).toBeGreaterThan(0);
    await db.call('analytics_set_opt_out', { p_session: t, p_opt_out: true });
    expect((await db.sql('select count(*)::int n from app.events where analytics_id = $1', [before]))[0].n).toBe(0);
    await db.call('dashboard', { p_session: t });
    const [{ analytics_id: after }] = await db.sql('select analytics_id::text from app.users u join app.sessions s on s.user_id = u.id where s.token_hash = $1', [sha256(t)]);
    expect((await db.sql('select count(*)::int n from app.events where analytics_id = $1', [after]))[0].n).toBe(0);
  });

  it('client events are allow-listed and stripped of rich properties', async () => {
    const t = await db.signIn('track@test.example');
    await expect(db.call('track', { p_session: t, p_name: 'wishlist_dump', p_props: {} })).rejects.toMatchObject({ code: 'bad_request' });
    await db.call('track', { p_session: t, p_name: 'invite_sent', p_props: { channel: 'link', nested: { a: 1 }, long: 'x'.repeat(200) } });
    const [row] = await db.sql(`select props from app.events where name = 'invite_sent' order by id desc limit 1`);
    expect(row.props).toEqual({ channel: 'link' });
  });

  it('admin analytics summarise the funnel', async () => {
    const admin = await db.signIn('analyst@test.example', { admin: true });
    const a = await db.call('admin_analytics', { p_session: admin });
    expect(a.funnel.find((f: { event: string }) => f.event === 'sign_in_completed').users).toBeGreaterThan(10);
    expect(a.activation.new_users).toBeGreaterThan(0);
    expect(a.daily_active).toHaveLength(30);
  });

  it('restored backups can re-apply deletions', async () => {
    const t = await db.signIn('restore@test.example');
    const id = await db.userId(t);
    await db.call('my_data_delete', { p_session: t, p_confirm: 'DELETE' });
    // Simulate a restore that brought the account back.
    await db.sql(`insert into app.users(id, email_hash) values ($1, 'restored')`, [id]);
    expect((await db.sql('select app.reapply_deletions() as n'))[0].n).toBe(1);
    expect(await db.sql('select count(*)::int n from app.users where id = $1', [id])).toEqual([{ n: 0 }]);
  });
});
