// Thin client for the Supabase Data API (database functions) and Edge
// Functions. There is deliberately no Supabase Auth: the session is an opaque
// token issued by our own sign-in function and passed as `p_session`.
import { config } from './config';

const SESSION_KEY = 'ss.session';

export const session = {
  get: () => localStorage.getItem(SESSION_KEY),
  set: (t: string) => localStorage.setItem(SESSION_KEY, t),
  clear: () => localStorage.removeItem(SESSION_KEY),
};

export class ApiError extends Error {
  constructor(
    public code: string,
    public detail: string,
    public status = 400,
  ) {
    super(detail || code);
  }
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json', apikey: config.anonKey };
  // Legacy anon keys are JWTs and also go in Authorization; new
  // "publishable" keys (sb_publishable_...) must not.
  if (config.anonKey.startsWith('eyJ')) h.Authorization = `Bearer ${config.anonKey}`;
  return h;
}

const unauthorisedListeners = new Set<() => void>();
export const onUnauthorised = (fn: () => void) => {
  unauthorisedListeners.add(fn);
  return () => {
    unauthorisedListeners.delete(fn);
  };
};

async function post<T>(url: string, body: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  } catch {
    throw new ApiError('network', 'Could not reach the server. Check your connection and try again.', 0);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || (data && data.ok === false)) {
    // Database functions: { code: 'P0001', message: <our code>, details: <text> }
    // Edge Functions:      { ok: false, error: <our code>, detail: <text> }
    const code = data?.error ?? data?.message ?? 'server_error';
    const detail =
      data?.detail ?? data?.details ?? (res.status >= 500 ? 'Something went wrong on our side. Please try again.' : String(code));
    if (code === 'unauthorised') unauthorisedListeners.forEach((fn) => fn());
    throw new ApiError(code, detail, res.status);
  }
  return data as T;
}

/** Call a database function, passing the current session automatically. */
export function rpc<T = any>(fn: string, args: Record<string, unknown> = {}): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return post<T>(`${config.supabaseUrl}/rest/v1/rpc/${fn}`, { p_session: session.get(), ...args });
}

/** Call a database function that does not need a session. */
export function rpcPublic<T = unknown>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  return post<T>(`${config.supabaseUrl}/rest/v1/rpc/${fn}`, args);
}

/** Call an Edge Function. */
export function fn<T = any>(name: string, body: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return post<T>(`${config.supabaseUrl}/functions/v1/${name}`, body);
}

// ---------------------------------------------------------------------------
// Shapes returned by the database functions.
// ---------------------------------------------------------------------------

export type Me = {
  id: string;
  display_name: string;
  department: string | null;
  avatar_emoji: string | null;
  is_admin: boolean;
  analytics_opt_out: boolean;
  onboarded: boolean;
  created_at: string;
  unread_notifications: number;
};

export type GroupStatus = 'open' | 'drawn' | 'completed' | 'cancelled';

export type GroupSummary = {
  id: string;
  name: string;
  emoji: string;
  status: GroupStatus;
  needs_redraw: boolean;
  exchange_date: string;
  draw_date: string | null;
  role: 'organiser' | 'member';
  participating: boolean;
  members: number;
  has_assignment: boolean;
  revealed: boolean;
  given: boolean;
};

export type Preferences = {
  wishlist: string;
  likes: string;
  dislikes: string;
  avoid: string;
  note: string;
  delivery: string;
  remote: boolean;
};

export type Member = {
  id: string;
  display_name: string;
  avatar_emoji: string | null;
  department: string | null;
  role: 'organiser' | 'member';
  participating: boolean;
  is_me: boolean;
};

export type GroupDetail = {
  group: {
    id: string;
    name: string;
    description: string;
    emoji: string;
    department: string | null;
    budget_min: number | null;
    budget_max: number | null;
    currency: string;
    exchange_date: string;
    signup_deadline: string | null;
    draw_date: string | null;
    max_participants: number | null;
    status: GroupStatus;
    needs_redraw: boolean;
    open_to_all: boolean;
    reveal_mode: RevealMode;
    created_at: string;
    drawn_at: string | null;
    completed_at: string | null;
    invite_token: string | null;
  };
  me: { role: 'organiser' | 'member'; participating: boolean };
  members: Member[];
  progress: { participants: number; purchased: number; given: number; received: number };
  assignment?: {
    receiver: { display_name: string; avatar_emoji: string | null; department: string | null; preferences: Preferences };
    revealed: boolean;
    purchased: boolean;
    given: boolean;
    received: boolean;
  };
  my_gift?: { received: boolean };
  organiser?: {
    exclusions: { giver_id: string; receiver_id: string }[];
    invites_pending: number;
    invites_accepted: number;
  };
  reveal?: { giver: string; giver_emoji: string | null; receiver: string; receiver_emoji: string | null }[];
  my_feedback?: number | null;
};

/** When members can see everyone's matches: once they've unwrapped their own, or only when the exchange closes. */
export type RevealMode = 'after_unwrap' | 'at_close';

export type DashboardGroup = {
  id: string;
  name: string;
  emoji: string;
  department: string | null;
  status: GroupStatus;
  exchange_date: string;
  draw_date: string | null;
  open_to_all: boolean;
  participants: number;
  purchased: number;
  given: number;
  received: number;
  is_member: boolean;
};

export type Dashboard = {
  headline: {
    groups: number;
    participants: number;
    gifts_given: number;
    gifts_received: number;
    completed_groups: number;
    people_signed_up: number;
  };
  groups: DashboardGroup[];
  departments: { department: string; people: number; participants: number }[];
  fastest: { name: string; emoji: string; days: number }[];
};

export type Notification = {
  id: string;
  kind: string;
  group_id: string | null;
  body: string;
  created_at: string;
  read: boolean;
};

export type Device = {
  id: string;
  device_label: string;
  created_at: string;
  last_seen_at: string;
  is_current: boolean;
};
