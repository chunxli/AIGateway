import { useState } from 'react';
import { Icon } from '../ui';

export function Login({ onSubmit, error }: { onSubmit: (secret: string) => Promise<void>; error: string }) {
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try { await onSubmit(secret.trim()); setSecret(''); } finally { setBusy(false); }
  }
  return <main className="login-page">
    <section className="login-hero" aria-hidden="true">
      <div className="brand"><div className="brand-icon"><Icon name="shield" size={18} /></div><div><strong>AI Gateway</strong><small>Control plane</small></div></div>
      <h2>统一接入 Foundry 模型<br />观测每一次调用</h2>
      <ul><li><Icon name="check" size={16} />Anthropic Messages 与 OpenAI Responses 原生透传</li><li><Icon name="check" size={16} />请求级用量、费用估算与性能分位数</li><li><Icon name="check" size={16} />Entra 上游身份，无自动重试；请求抓包（含正文）默认保留 7 天，可在请求记录页关闭</li></ul>
    </section>
    <div className="login-card">
      <p className="eyebrow">Local development portal</p>
      <h1>连接管理台</h1><p className="muted">此入口仅供本机开发使用。</p>
      <form onSubmit={submit}><label htmlFor="credential">本机访问凭据</label>
        <input id="credential" type="password" autoComplete="off" value={secret} onChange={e => setSecret(e.target.value)} placeholder="粘贴本机凭据" required autoFocus />
        {error && <div className="error" role="alert"><Icon name="alert" size={16} /><span>{error}</span></div>}
        <button className="primary full" disabled={busy}>{busy ? '连接中…' : <>连接<Icon name="arrow" size={16} /></>}</button>
      </form>
      <div className="login-help"><Icon name="key" size={14} /><span>在项目目录运行 <code>node dist\src\credential.js | Set-Clipboard</code> 后粘贴。凭据只保存在当前页面内存中。</span></div>
    </div>
  </main>;
}
