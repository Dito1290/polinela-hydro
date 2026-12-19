import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState } from 'react-native';
import { ApiError, apiRequest, type Connection } from '../api';
import type { ActiveAlarm, CommandRecord, Freshness, LatestResponse, RelaysResponse, StatusResponse } from '../types';
import { isOpenCommand } from '../viewmodel';
import { useSettings } from './settings';

const COMMAND_POLL_MS = 3000;

export interface BackendLink {
  /** null = not tried yet */
  reachable: boolean | null;
  lastOkAt: number | null;
  error: ApiError | null;
}

/** Outcome of the latest command per channel as the app saw it, including HTTP-level failures. */
export interface CommandUi {
  /** Request in flight to the backend (before a CommandRecord exists). */
  submitting: boolean;
  command: CommandRecord | null;
  error: string | null;
}

interface HydroContextValue {
  conn: Connection;
  status: StatusResponse | null;
  latest: LatestResponse | null;
  relays: RelaysResponse | null;
  alarms: ActiveAlarm[];
  link: BackendLink;
  /** Data age computed on the device so it keeps growing while the server is unreachable. */
  dataAgeMs: number | null;
  dataState: Freshness;
  now: number;
  commandUi: Record<number, CommandUi>;
  sendRelay: (channel: number, action: 'on' | 'off') => Promise<void>;
  sendAuto: () => Promise<void>;
  refresh: () => Promise<void>;
}

const HydroContext = createContext<HydroContextValue | null>(null);

export function HydroProvider({ children }: { children: ReactNode }) {
  const { settings, configured } = useSettings();
  const conn = useMemo(() => ({ baseUrl: settings.baseUrl, token: settings.token }), [settings.baseUrl, settings.token]);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [latest, setLatest] = useState<LatestResponse | null>(null);
  const [relays, setRelays] = useState<RelaysResponse | null>(null);
  const [alarms, setAlarms] = useState<ActiveAlarm[]>([]);
  const [link, setLink] = useState<BackendLink>({ reachable: null, lastOkAt: null, error: null });
  const [now, setNow] = useState(Date.now());
  const [commandUi, setCommandUi] = useState<Record<number, CommandUi>>({});
  const clockOffset = useRef(0);
  const inFlight = useRef(false);
  const locks = useRef<Record<number, boolean>>({});

  // Drop data from a previous server/token so it can't be mistaken for current readings.
  useEffect(() => {
    setStatus(null);
    setLatest(null);
    setRelays(null);
    setAlarms([]);
    setCommandUi({});
    setLink({ reachable: null, lastOkAt: null, error: null });
  }, [conn]);

  const refresh = useCallback(async () => {
    if (!configured || inFlight.current) return;
    inFlight.current = true;
    try {
      const [s, l, r, a] = await Promise.all([
        apiRequest<StatusResponse>(conn, '/api/status', { timeoutMs: 8000 }),
        apiRequest<LatestResponse>(conn, '/api/telemetry/latest', { timeoutMs: 8000 }),
        apiRequest<RelaysResponse>(conn, '/api/relays', { timeoutMs: 8000 }),
        apiRequest<{ alarms: ActiveAlarm[] }>(conn, '/api/alarms/active', { timeoutMs: 8000 }),
      ]);
      clockOffset.current = s.serverTime - Date.now();
      setStatus(s);
      setLatest(l);
      setRelays(r);
      setAlarms(a.alarms);
      setLink({ reachable: true, lastOkAt: Date.now(), error: null });
    } catch (err) {
      const e = err instanceof ApiError ? err : new ApiError('unknown', 'Galat tidak dikenal.');
      setLink((prev) => ({ ...prev, reachable: false, error: e }));
    } finally {
      inFlight.current = false;
    }
  }, [conn, configured]);

  useEffect(() => {
    if (!configured) return;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer) return;
      void refresh();
      timer = setInterval(() => void refresh(), settings.pollSeconds * 1000);
    };
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    if (AppState.currentState === 'active') start();
    const sub = AppState.addEventListener('change', (st) => (st === 'active' ? start() : stop()));
    return () => {
      stop();
      sub.remove();
    };
  }, [configured, refresh, settings.pollSeconds]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  // Follow open commands until the backend reports an outcome (confirmed / denied / timeout).
  useEffect(() => {
    const open = Object.entries(commandUi)
      .map(([k, u]) => [Number(k), u] as const)
      .filter(([, u]) => u.command && isOpenCommand(u.command.status));
    if (!open.length) return;
    const t = setTimeout(async () => {
      for (const [key, u] of open) {
        try {
          const res = await apiRequest<{ command: CommandRecord }>(conn, `/api/commands/${u.command!.id}`, { timeoutMs: 8000 });
          setCommandUi((p) => ({ ...p, [key]: { ...p[key], command: res.command } }));
          if (!isOpenCommand(res.command.status)) void refresh();
        } catch {
          // Transient network error: keep polling; the status stays "awaiting" rather than guessing.
        }
      }
    }, COMMAND_POLL_MS);
    return () => clearTimeout(t);
  }, [commandUi, conn, refresh]);

  const submit = useCallback(
    async (key: number, path: string, body?: unknown) => {
      // Synchronous lock: blocks double taps before React re-renders the disabled button.
      if (locks.current[key]) return;
      locks.current[key] = true;
      setCommandUi((p) => ({ ...p, [key]: { submitting: true, command: null, error: null } }));
      try {
        const res = await apiRequest<{ command: CommandRecord }>(conn, path, { method: 'POST', body, timeoutMs: 12000 });
        setCommandUi((p) => ({ ...p, [key]: { submitting: false, command: res.command, error: null } }));
      } catch (err) {
        const e = err as ApiError;
        const message =
          e.code === 'timeout'
            ? 'Server tidak merespons. Status perintah tidak pasti; periksa status relay sebelum mengulang.'
            : e.message;
        setCommandUi((p) => ({ ...p, [key]: { submitting: false, command: null, error: message } }));
      } finally {
        locks.current[key] = false;
      }
      void refresh();
    },
    [conn, refresh],
  );

  const sendRelay = useCallback((channel: number, action: 'on' | 'off') => submit(channel, `/api/relays/${channel}/command`, { action }), [submit]);
  const sendAuto = useCallback(() => submit(0, '/api/system/auto'), [submit]);

  const lastReceivedAt = latest?.receivedAt ?? null;
  const staleAfterMs = latest?.freshness.staleAfterMs ?? 150_000;
  const dataAgeMs = lastReceivedAt === null ? null : Math.max(0, now + clockOffset.current - lastReceivedAt);
  const dataState: Freshness = dataAgeMs === null ? 'none' : dataAgeMs > staleAfterMs ? 'stale' : 'fresh';

  const value = useMemo(
    () => ({ conn, status, latest, relays, alarms, link, dataAgeMs, dataState, now, commandUi, sendRelay, sendAuto, refresh }),
    [conn, status, latest, relays, alarms, link, dataAgeMs, dataState, now, commandUi, sendRelay, sendAuto, refresh],
  );
  return <HydroContext.Provider value={value}>{children}</HydroContext.Provider>;
}

export function useHydro() {
  const ctx = useContext(HydroContext);
  if (!ctx) throw new Error('useHydro outside HydroProvider');
  return ctx;
}
