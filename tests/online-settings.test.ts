import { afterEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase, type Database } from '../src/db/ledger.ts';
import { OnlineSettings, onlineConnectionSchema } from '../src/online-settings.ts';
import { loadConfig } from '../src/config.ts';

const dbs: Database[] = [];
afterEach(async () => { for (const d of dbs.splice(0)) await d.close().catch(() => {}); });
async function database() { const db = await openDatabase(); dbs.push(db); await migrate(db); return db; }
const conn = (id: string) => ({ id, label: id, kind: 'federated' as const, tenantId: '11111111-0000-0000-0000-000000000000', subscriptionId: '22222222-0000-0000-0000-000000000000', clientId: '33333333-0000-0000-0000-000000000000' });

describe('online settings store', () => {
  it('seeds each section once and never overwrites it on later starts', async () => {
    const db = await database();
    const first = await OnlineSettings.load(db, { connections: [conn('me')] });
    expect(first.snapshot().connections.map(c => c.id)).toEqual(['me']);
    expect(first.snapshot().versions).toEqual({ connections: 1, models: 1, apps: 1 });
    const second = await OnlineSettings.load(db, { connections: [conn('other')] });
    expect(second.snapshot().connections.map(c => c.id)).toEqual(['me']);
  });

  it('bumps the version, records who changed what, and rejects stale or invalid writes', async () => {
    const db = await database();
    const s = await OnlineSettings.load(db, {});
    const after = await s.update('connections', [conn('me')], 1, 'admin:oid-1', 'Added connection me');
    expect(after.versions.connections).toBe(2);
    expect(await s.audit()).toMatchObject([{ admin: 'admin:oid-1', action: 'update_connections', target: 'connections', summary: 'Added connection me' }]);
    await expect(s.update('connections', [], 1, 'admin:oid-1', 'stale')).rejects.toMatchObject({ status: 409, code: 'settings_conflict' });
    await expect(s.update('connections', [{ ...conn('x'), clientId: undefined }], 2, 'admin:oid-1', 'bad')).rejects.toMatchObject({ status: 400 });
    // A rejected write changes nothing and leaves no audit entry.
    expect(s.snapshot().versions.connections).toBe(2);
    expect(await s.audit()).toHaveLength(1);
  });

  it('runs the cross-section check before writing', async () => {
    const db = await database();
    const s = await OnlineSettings.load(db, {}, c => { if (c.models.some(m => m.connection && !c.connections.some(x => x.id === m.connection))) throw new Error('Model uses an unknown connection'); });
    const model = { ...(await loadConfig()).models[0]!, connection: 'me' };
    await expect(s.update('models', [model], 1, 'admin:a', 'x')).rejects.toMatchObject({ status: 400, message: 'Model uses an unknown connection' });
    await s.update('connections', [conn('me')], 1, 'admin:a', 'x');
    expect((await s.update('models', [model], 1, 'admin:a', 'x')).models).toHaveLength(1);
  });

  it('lets another replica pick up a change on its next poll', async () => {
    const db = await database();
    const a = await OnlineSettings.load(db, {});
    const b = await OnlineSettings.load(db, {});
    const seen: string[][] = [];
    b.onChange(snapshot => seen.push(snapshot.connections.map(c => c.id)));
    expect(await b.poll()).toBe(false);
    await a.update('connections', [conn('me')], 1, 'admin:a', 'x');
    expect(await b.poll()).toBe(true);
    expect(b.snapshot().connections.map(c => c.id)).toEqual(['me']);
    expect(seen).toEqual([['me']]);
    // b writes on top of a's change with the version it now knows.
    await b.update('connections', [conn('me'), conn('us')], 2, 'admin:b', 'y');
    expect(await a.poll()).toBe(true);
    expect(a.snapshot().connections.map(c => c.id)).toEqual(['me', 'us']);
  });

  it('validates connections: kinds, client IDs and the reserved id', () => {
    expect(() => onlineConnectionSchema.parse({ ...conn('default') })).toThrow('reserved');
    expect(() => onlineConnectionSchema.parse({ id: 'home', label: 'Home', kind: 'managed-identity', tenantId: '11111111-0000-0000-0000-000000000000', clientId: '33333333-0000-0000-0000-000000000000' })).toThrow('no client ID');
    expect(onlineConnectionSchema.parse({ id: 'home', label: 'Home', kind: 'managed-identity', tenantId: '11111111-0000-0000-0000-000000000000' }).kind).toBe('managed-identity');
  });
});
