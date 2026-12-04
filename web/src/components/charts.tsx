// Small, dependency-free chart pieces. All single-series (one validated
// green), values in text tokens, hover/focus tooltips, and a table view.
import { useState, type ReactNode } from 'react';

const compact = (n: number) =>
  Math.abs(n) >= 10000 ? new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n) : n.toLocaleString();

export function StatTile({ label, value, sub }: { label: string; value: number | string; sub?: ReactNode }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{typeof value === 'number' ? compact(value) : value}</span>
      {sub ? <span className="stat-sub">{sub}</span> : null}
    </div>
  );
}

/** Rows of name · bar · figure. Each bar is a ratio of its own whole. */
export function MeterList({ rows, label }: { rows: { name: ReactNode; value: number; max: number; figure?: string; tip?: string }[]; label: string }) {
  return (
    <ul className="meter-list" aria-label={label}>
      {rows.map((r, i) => {
        const pct = r.max > 0 ? Math.min(100, (r.value / r.max) * 100) : 0;
        const fig = r.figure ?? `${r.value}/${r.max}`;
        return (
          <li key={i} className="meter-row">
            <span className="meter-name">{r.name}</span>
            <span className="meter-track" tabIndex={0} role="img" aria-label={r.tip ?? fig} data-tip={r.tip ?? fig}>
              <span className="meter-fill" style={{ width: `${pct}%` }} />
            </span>
            <span className="meter-fig">{fig}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Horizontal bars sharing one baseline and one scale. */
export function BarList({ rows, label, format = (n: number) => n.toLocaleString() }: {
  rows: { name: string; value: number; tip?: string }[]; label: string; format?: (n: number) => string;
}) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ChartWithTable label={label} head={['', 'Value']} table={rows.map((r) => [r.name, format(r.value)])}>
      <ul className="bar-list" aria-hidden>
        {rows.map((r) => (
          <li key={r.name} className="bar-row">
            <span className="bar-name">{r.name}</span>
            <span className="bar-area">
              <span className="bar" style={{ width: `${(r.value / max) * 100}%` }} tabIndex={-1} data-tip={r.tip ?? `${r.name}: ${format(r.value)}`} />
              <span className="bar-value">{format(r.value)}</span>
            </span>
          </li>
        ))}
      </ul>
    </ChartWithTable>
  );
}

/** Vertical columns over time (e.g. daily active users). */
export function Columns({ points, label }: { points: { x: string; label: string; value: number }[]; label: string }) {
  const max = Math.max(1, ...points.map((p) => p.value));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1];
  const last = points[points.length - 1];
  return (
    <ChartWithTable label={label} head={['Day', 'Users']} table={points.map((p) => [p.label, String(p.value)])}>
      <div className="columns" aria-hidden>
        <div className="columns-axis">
          {[...ticks].reverse().map((t) => <span key={t}>{t}</span>)}
        </div>
        <div className="columns-plot">
          {ticks.map((t) => <span key={t} className="grid" style={{ bottom: `${(t / top) * 100}%` }} />)}
          {points.map((p) => (
            <span key={p.x} className="col-slot" data-tip={`${p.label}: ${p.value} ${p.value === 1 ? 'user' : 'users'}`}>
              <span className="col" style={{ height: `${(p.value / top) * 100}%` }} />
            </span>
          ))}
        </div>
        <div className="columns-x">
          <span>{points[0]?.label}</span>
          <span>{last ? `${last.label} · ${last.value}` : ''}</span>
        </div>
      </div>
    </ChartWithTable>
  );
}

function niceTicks(max: number): number[] {
  const step = max <= 5 ? 1 : max <= 10 ? 2 : Math.pow(10, Math.floor(Math.log10(max))) * (max / Math.pow(10, Math.floor(Math.log10(max))) > 5 ? 2 : 1);
  const out: number[] = [];
  for (let t = 0; t <= max + step - 1e-9; t += step) out.push(Math.round(t));
  if (out[out.length - 1] < max) out.push(out[out.length - 1] + step);
  return out;
}

function ChartWithTable({ label, head, table, children }: { label: string; head: string[]; table: string[][]; children: ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <figure className="chart">
      <figcaption>
        <span>{label}</span>
        <button className="link small" onClick={() => setAsTable((t) => !t)} aria-pressed={asTable}>
          {asTable ? 'Show chart' : 'Show table'}
        </button>
      </figcaption>
      {asTable ? (
        <table className="data-table">
          <thead><tr>{head.map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
          <tbody>{table.map((r, i) => <tr key={i}>{r.map((c, j) => (j === 0 ? <th key={j} scope="row">{c}</th> : <td key={j}>{c}</td>))}</tr>)}</tbody>
        </table>
      ) : (
        <>
          {children}
          <table className="sr-only">
            <caption>{label}</caption>
            <tbody>{table.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
          </table>
        </>
      )}
    </figure>
  );
}
