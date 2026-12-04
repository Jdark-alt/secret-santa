// The company-wide dashboard. Aggregates only: group names, sizes and
// progress counts. Never people, pairings or wishlists.
import { useMemo, useState } from 'react';
import { rpc, type Dashboard, type DashboardGroup } from '../api';
import { track } from '../analytics';
import { MeterList, StatTile } from '../components/charts';
import { countdown, formatDate } from '../format';
import { Link, navigate } from '../router';
import { Button, Empty, LoadError, PageHeader, Spinner, StatusPill, errorText, useLoad, useToast } from '../ui';

type StageFilter = 'all' | 'open' | 'drawn' | 'completed';

export function DashboardPage() {
  const { data, error, loading, reload } = useLoad(() => rpc<Dashboard>('dashboard'));
  const [q, setQ] = useState('');
  const [dept, setDept] = useState('all');
  const [stage, setStage] = useState<StageFilter>('all');

  const departments = useMemo(
    () => [...new Set((data?.groups ?? []).map((g) => g.department).filter(Boolean) as string[])].sort(),
    [data],
  );
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (data?.groups ?? []).filter(
      (g) =>
        (!needle || g.name.toLowerCase().includes(needle)) &&
        (dept === 'all' || g.department === dept) &&
        (stage === 'all' || g.status === stage),
    );
  }, [data, q, dept, stage]);

  const filtered = (k: string, v: string) => track('dashboard_filtered', { filter: k, value: k === 'search' ? 'text' : v });

  if (loading && !data) return <Spinner />;
  if (error && !data) return <div className="narrow"><LoadError error={error} retry={reload} /></div>;
  if (!data) return null;
  const h = data.headline;
  const inAny = data.groups.some((g) => g.is_member);
  const openToJoin = data.groups.filter((g) => g.open_to_all && !g.is_member);
  const topDept = data.departments[0];

  return (
    <div className="page dashboard">
      <PageHeader eyebrow="Across the company" title="The Secret Santa season">
        <p className="lede">Who’s taking part and how far along everyone is. Just the numbers, never who’s gifting whom.</p>
      </PageHeader>

      <section className="hero-stat card">
        <div>
          <span className="stat-label">Gifts handed over so far</span>
          <span className="hero-figure">{h.gifts_given.toLocaleString()}</span>
          <span className="stat-sub">{h.gifts_received.toLocaleString()} confirmed received</span>
        </div>
        <div className="kpis">
          <StatTile label="Groups" value={h.groups} sub={`${h.completed_groups} completed`} />
          <StatTile label="People taking part" value={h.participants} sub={`of ${h.people_signed_up} signed up`} />
          {topDept ? <StatTile label="Most active team" value={topDept.department} sub={`${topDept.participants} taking part`} /> : null}
        </div>
      </section>

      {!inAny ? (
        <section className="cta-card">
          <div>
            <h2>Want in?</h2>
            <p>{openToJoin.length ? 'Some groups are open to everyone: join one below, or start your own.' : 'Start a group for your team. It takes under a minute.'}</p>
          </div>
          <Link to="/groups/new" className="btn btn-gold">Start a group</Link>
        </section>
      ) : null}

      <section aria-label="Groups" className="dash-groups">
        <div className="filters" role="search">
          <input type="search" placeholder="Search groups" aria-label="Search groups by name" value={q}
            onChange={(e) => setQ(e.target.value)} onBlur={() => q && filtered('search', q)} />
          <select aria-label="Filter by team" value={dept} onChange={(e) => { setDept(e.target.value); filtered('department', 'set'); }}>
            <option value="all">All teams</option>
            {departments.map((d) => <option key={d}>{d}</option>)}
          </select>
          <div className="segmented" role="group" aria-label="Filter by stage">
            {(['all', 'open', 'drawn', 'completed'] as StageFilter[]).map((s) => (
              <button key={s} aria-pressed={stage === s} onClick={() => { setStage(s); filtered('stage', s); }}>
                {s === 'all' ? 'All' : s === 'open' ? 'Signing up' : s === 'drawn' ? 'Drawn' : 'Done'}
              </button>
            ))}
          </div>
        </div>

        {groups.length === 0 ? (
          <Empty icon="🔍" title={data.groups.length ? 'No groups match' : 'No groups yet'}>
            <p>{data.groups.length ? 'Try a different filter.' : 'Be the first! Start a group for your team.'}</p>
          </Empty>
        ) : (
          <ul className="dash-grid">
            {groups.map((g) => <DashCard key={g.id} g={g} />)}
          </ul>
        )}
      </section>

      <div className="dash-bottom">
        {data.departments.length ? (
          <section className="card">
            <h2>Participation by team</h2>
            <p className="muted">People in at least one group, out of everyone signed up from that team.</p>
            <MeterList
              label="Participation by team"
              rows={data.departments.map((d) => ({
                name: d.department, value: d.participants, max: d.people,
                figure: `${Math.round((d.participants / Math.max(1, d.people)) * 100)}%`,
                tip: `${d.department}: ${d.participants} of ${d.people} taking part`,
              }))}
            />
          </section>
        ) : null}
        <section className="card">
          <h2>Fastest to finish 🏁</h2>
          {data.fastest.length ? (
            <ol className="podium">
              {data.fastest.map((f, i) => (
                <li key={i}><span className="podium-rank">{['🥇', '🥈', '🥉'][i]}</span><span>{f.emoji} {f.name}</span><span className="muted">{f.days} days</span></li>
              ))}
            </ol>
          ) : <p className="muted">No group has finished yet. Who’ll be first?</p>}
        </section>
      </div>
    </div>
  );
}

function DashCard({ g }: { g: DashboardGroup }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  async function join() {
    setBusy(true);
    try {
      await rpc('group_join', { p_kind: 'open', p_token: g.id });
      toast(`You joined ${g.name}!`, 'success');
      navigate(`/g/${g.id}`);
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  }
  const drawn = g.status !== 'open';
  return (
    <li className="dash-card card">
      <div className="dash-card-head">
        <span className="dash-emoji" aria-hidden>{g.emoji}</span>
        <div>
          <h3>{g.is_member ? <Link to={`/g/${g.id}`}>{g.name}</Link> : g.name}</h3>
          <p className="muted small">{g.department ?? 'Any team'} · {g.participants} {g.participants === 1 ? 'person' : 'people'}</p>
        </div>
      </div>
      <div className="dash-card-meta">
        <StatusPill status={g.status} exchangeDate={g.exchange_date} />
        <span className="small muted">Exchange {formatDate(g.exchange_date)} · {countdown(g.exchange_date)}</span>
      </div>
      {drawn ? (
        <MeterList
          label={`${g.name} progress`}
          rows={[
            { name: 'Bought', value: g.purchased, max: g.participants },
            { name: 'Given', value: g.given, max: g.participants },
            { name: 'Received', value: g.received, max: g.participants },
          ]}
        />
      ) : (
        <p className="small muted">{g.draw_date ? `Names drawn ${formatDate(g.draw_date)}` : 'Waiting for the draw'}</p>
      )}
      {g.is_member ? <span className="pill pill-ghost">You’re in</span> : g.open_to_all ? (
        <Button small variant="gold" loading={busy} onClick={join}>Join this group</Button>
      ) : null}
    </li>
  );
}
