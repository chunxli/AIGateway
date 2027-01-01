import { useEffect, useState } from 'react';
import { api, describeError, type Ctx } from '../lib';

type Entry = { at: string; admin: string; action: string; target: string; summary: string };
const actionLabel: Record<string, string> = {
  update_connections: '修改连接', update_models: '修改模型', update_apps: '修改接入方', inventory_sync: '同步资源',
};

/** Online only: who changed which settings, newest first. Metadata only. */
export function OnlineAudit({ ctx }: { ctx: Ctx }) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const { token, version, setError } = ctx;
  useEffect(() => {
    let active = true;
    void api<{ entries: Entry[] }>('/portal/api/online/audit', token).then(r => { if (active) setEntries(r.entries); }).catch(e => { if (active) setError(describeError(e)); });
    return () => { active = false; };
  }, [token, version, setError]);
  return <>
    <div className="heading"><div><p className="eyebrow">Audit</p><h1>审计日志</h1><p className="muted">管理员对连接、模型和接入方的每次修改与资源同步，最近 200 条。只记录元数据。</p></div></div>
    <section className="card table-card"><table><thead><tr><th>时间</th><th>管理员</th><th>操作</th><th>对象</th><th>内容</th></tr></thead><tbody>
      {(entries ?? []).map((e, i) => <tr key={`${e.at}-${i}`}><td>{new Date(e.at).toLocaleString()}</td><td className="mono">{e.admin}</td><td>{actionLabel[e.action] ?? e.action}</td><td>{e.target}</td><td><small>{e.summary}</small></td></tr>)}
    </tbody></table>{entries && !entries.length && <div className="empty">还没有管理操作。</div>}</section>
  </>;
}
