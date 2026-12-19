import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { normalizeBaseUrl } from '../api';

const SETTINGS_KEY = 'hydro.settings.v1';
const TOKEN_KEY = 'hydro.accessToken';

export const POLL_OPTIONS = [5, 10, 30] as const;

export interface Settings {
  /** Non-secret, stored in AsyncStorage. */
  baseUrl: string;
  pollSeconds: (typeof POLL_OPTIONS)[number];
  /** Read assistant answers aloud automatically. */
  autoSpeak: boolean;
  /** Secret, stored only in the OS keychain via SecureStore. */
  token: string;
}

const DEFAULTS: Settings = {
  baseUrl: process.env.EXPO_PUBLIC_API_URL ?? '',
  pollSeconds: 10,
  autoSpeak: true,
  token: '',
};

interface SettingsContextValue {
  settings: Settings;
  loaded: boolean;
  configured: boolean;
  update: (patch: Partial<Settings>) => Promise<void>;
}

const SettingsContext = createContext<SettingsContextValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings>(DEFAULTS);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const [raw, token] = await Promise.all([AsyncStorage.getItem(SETTINGS_KEY), SecureStore.getItemAsync(TOKEN_KEY)]);
        const stored = raw ? JSON.parse(raw) : {};
        setSettings({
          baseUrl: typeof stored.baseUrl === 'string' ? stored.baseUrl : DEFAULTS.baseUrl,
          pollSeconds: POLL_OPTIONS.includes(stored.pollSeconds) ? stored.pollSeconds : DEFAULTS.pollSeconds,
          autoSpeak: typeof stored.autoSpeak === 'boolean' ? stored.autoSpeak : DEFAULTS.autoSpeak,
          token: token ?? '',
        });
      } catch {
        // Corrupt storage: fall back to defaults; the user can re-enter settings.
      } finally {
        setLoaded(true);
      }
    })();
  }, []);

  const update = useCallback(async (patch: Partial<Settings>) => {
    const next = await new Promise<Settings>((resolve) =>
      setSettings((prev) => {
        const merged = { ...prev, ...patch };
        if (patch.baseUrl !== undefined) merged.baseUrl = normalizeBaseUrl(patch.baseUrl);
        resolve(merged);
        return merged;
      }),
    );
    await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify({ baseUrl: next.baseUrl, pollSeconds: next.pollSeconds, autoSpeak: next.autoSpeak }));
    if (patch.token !== undefined) {
      if (next.token) await SecureStore.setItemAsync(TOKEN_KEY, next.token);
      else await SecureStore.deleteItemAsync(TOKEN_KEY);
    }
  }, []);

  const value = useMemo(
    () => ({ settings, loaded, configured: !!settings.baseUrl && !!settings.token, update }),
    [settings, loaded, update],
  );
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export function useSettings() {
  const ctx = useContext(SettingsContext);
  if (!ctx) throw new Error('useSettings outside SettingsProvider');
  return ctx;
}
