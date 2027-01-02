import { z } from 'zod';

const appId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
/**
 * A mobile app whose installations get Gateway tokens through Apple App Attest. Each App Attest
 * environment maps to a "mobile" app entry (limits, allowed models); an environment that is not
 * listed is refused. Only IDs and the Key Vault key URL are stored, never key material.
 */
export const mobileAppSchema = z.object({
  id: appId,
  label: z.string().max(80).optional(),
  // "<Team ID>.<bundle ID>", hashed as the App Attest relying party ID.
  appIdentifier: z.string().regex(/^[A-Z0-9]{10}\.[A-Za-z0-9.-]{1,200}$/, 'appIdentifier is "<Team ID>.<bundle ID>"'),
  environments: z.object({
    // App Store and TestFlight installs (aaguid "appattest").
    production: z.object({ appId }).strict().optional(),
    // Xcode installs on a device (aaguid "appattestdevelop").
    development: z.object({ appId }).strict().optional(),
  }).strict().refine(e => e.production || e.development, 'At least one environment is needed'),
  // Versionless key URL; the Gateway signs with the key's versions (non-exportable EC P-256).
  keyVaultKeyId: z.string().regex(/^https:\/\/[a-z0-9-]{3,24}\.vault\.azure\.net\/keys\/[A-Za-z0-9-]{1,127}$/, 'keyVaultKeyId is https://<vault>.vault.azure.net/keys/<name>'),
  tokenTtlSeconds: z.number().int().min(300).max(900).default(600),
}).strict();
export type MobileApp = z.infer<typeof mobileAppSchema>;

export const mobileAppsSchema = z.array(mobileAppSchema).max(20).superRefine((list, ctx) => {
  const ids = new Set<string>(), identifiers = new Set<string>(), appIds = new Set<string>();
  for (const m of list) {
    if (ids.has(m.id)) ctx.addIssue({ code: 'custom', message: `Duplicate mobile app "${m.id}"` });
    if (identifiers.has(m.appIdentifier)) ctx.addIssue({ code: 'custom', message: `Two mobile apps share ${m.appIdentifier}` });
    ids.add(m.id); identifiers.add(m.appIdentifier);
    for (const env of [m.environments.production, m.environments.development]) {
      if (!env) continue;
      if (appIds.has(env.appId)) ctx.addIssue({ code: 'custom', message: `App "${env.appId}" is used by more than one mobile environment` });
      appIds.add(env.appId);
    }
  }
});
