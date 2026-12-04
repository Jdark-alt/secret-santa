// Session state. Sessions last about a year and are extended silently each
// time the app opens (session_touch), so there is no password to forget.
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ApiError, onUnauthorised, rpc, session, type Me } from './api';
import { deviceLabel, deviceType } from './device';

type AuthState =
  | { status: 'loading'; me: null }
  | { status: 'signed_out'; me: null }
  | { status: 'signed_in'; me: Me };

type AuthApi = AuthState & {
  signedIn: (token: string) => Promise<Me>;
  refresh: () => Promise<void>;
  setMe: (me: Me) => void;
  signOut: () => Promise<void>;
  signedOutElsewhere: () => void;
};

const Ctx = createContext<AuthApi | null>(null);

const RETURN_KEY = 'ss.returnTo';
export const returnTo = {
  set: (path: string) => sessionStorage.setItem(RETURN_KEY, path),
  take: () => {
    const p = sessionStorage.getItem(RETURN_KEY);
    sessionStorage.removeItem(RETURN_KEY);
    return p;
  },
};

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>(() =>
    session.get() ? { status: 'loading', me: null } : { status: 'signed_out', me: null },
  );

  const touch = useCallback(async () => {
    const me = await rpc<Me>('session_touch', { p_device_type: deviceType(), p_device_label: deviceLabel() });
    setState({ status: 'signed_in', me });
    return me;
  }, []);

  useEffect(() => {
    if (!session.get()) return;
    touch().catch((e) => {
      if (e instanceof ApiError && e.code === 'unauthorised') {
        session.clear();
        setState({ status: 'signed_out', me: null });
      } else {
        // Offline or server hiccup: keep the session and let the user retry.
        setState({ status: 'signed_out', me: null });
      }
    });
  }, [touch]);

  useEffect(
    () =>
      onUnauthorised(() => {
        session.clear();
        setState({ status: 'signed_out', me: null });
      }),
    [],
  );

  const api = useMemo<AuthApi>(
    () => ({
      ...state,
      signedIn: async (token) => {
        session.set(token);
        return touch();
      },
      refresh: async () => {
        const me = await rpc<Me>('me');
        setState({ status: 'signed_in', me });
      },
      setMe: (me) => setState({ status: 'signed_in', me }),
      signOut: async () => {
        await rpc('session_revoke', { p_session_id: null }).catch(() => undefined);
        session.clear();
        setState({ status: 'signed_out', me: null });
      },
      signedOutElsewhere: () => {
        session.clear();
        setState({ status: 'signed_out', me: null });
      },
    }),
    [state, touch],
  );

  return <Ctx.Provider value={api}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthApi {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}

/** The signed-in user; only call inside signed-in routes. */
export function useMe(): Me {
  const a = useAuth();
  if (a.status !== 'signed_in') throw new Error('useMe while signed out');
  return a.me;
}
