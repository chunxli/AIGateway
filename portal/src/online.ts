import { useCallback, useEffect, useState } from 'react';
import { api, describeError, post, type Ctx } from './lib';

// Online Portal: runtime settings kept in the Gateway database and edited by the administrator.
export type OnlineConnection = { id: string; label: string; kind: 'managed-identity' | 'federated'; tenantId: string; subscriptionId?: string; clientId?: string };
/** A Gateway model as stored; unknown fields are kept when saving. */
export type OnlineModel = {
  id: string; baseModel: string; version: string | null; protocol: 'messages' | 'responses' | 'images' | 'speech' | 'transcription' | 'video'; provider: string; resource: string; deployment: string;
  endpoint: string; connection?: string;
  capabilities: { tools: boolean | null; vision: boolean | null; reasoning: boolean | null };
  limits: { input: number | null; output: number | null };
  [field: string]: unknown;
};
export type AppLimits = { requestsPerMinute?: number; userRequestsPerMinute?: number; dailyTokens?: number; userDailyTokens?: number; dailyCostUsd?: number; userDailyCostUsd?: number; dailyRequests?: number; userDailyRequests?: number };
export type AppIssuer = {
  kind: 'app' | 'entra' | 'mobile'; appId: string; label?: string; allowedModels?: string[]; limits: AppLimits;
  issuer?: string; jwksUri?: string; audience?: string; algorithms?: ('ES256' | 'RS256')[]; maxTokenLifetimeSeconds?: number;
  tenantId?: string; requiredRoles?: string[];
};
/** A mobile app whose installations get tokens through Apple App Attest (src/mobile). */
export type MobileAppSetting = {
  id: string; label?: string; appIdentifier: string;
  environments: { production?: { appId: string }; development?: { appId: string } };
  keyVaultKeyId: string; tokenTtlSeconds?: number;
};
export type Section = 'connections' | 'models' | 'apps' | 'mobileApps';
export type OnlineSettings = {
  connections: OnlineConnection[]; models: OnlineModel[]; apps: AppIssuer[]; mobileApps: MobileAppSetting[];
  versions: Record<Section, number>;
  identity: { inferenceClientId: string };
};

/**
 * Loads the online settings and saves one section with the version it was read at. A conflict
 * (someone else saved first) or a rejected change shows the error and reloads the current values.
 */
export function useOnlineSettings(ctx: Ctx) {
  const { token, setError } = ctx;
  const [settings, setSettings] = useState<OnlineSettings | null>(null);
  const reload = useCallback(() => api<OnlineSettings>('/portal/api/online/settings', token).then(setSettings).catch(e => setError(describeError(e))), [token, setError]);
  useEffect(() => { void reload(); }, [reload]);
  const save = useCallback(async <S extends Section>(section: S, value: OnlineSettings[S]): Promise<boolean> => {
    if (!settings) return false;
    try {
      setSettings(await post<OnlineSettings>(`/portal/api/online/settings/${section}`, token, { value, version: settings.versions[section] }));
      return true;
    } catch (e) {
      setError(describeError(e));
      await reload();
      return false;
    }
  }, [settings, token, setError, reload]);
  return { settings, setSettings, reload, save };
}

/** Empty input means "not set"; otherwise a positive whole number. */
export const optionalNumber = (v: string): number | undefined => v.trim() === '' ? undefined : Number(v);
export const nullableNumber = (v: string): number | null => v.trim() === '' ? null : Number(v);
