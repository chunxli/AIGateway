# 本地浏览器 Entra ID 登录（InteractiveBrowserCredential）——可复用总结

适用场景：**本机运行**的 Node.js 工具或服务，需要以**当前用户身份**调用 Azure 资源（Foundry / Azure OpenAI 推理、ARM 管理面、Cost Management 等），且不想依赖 `az login`，也不想使用 API Key。

不适用：多用户在线服务、浏览器不在本机的服务器部署（见文末“何时改用其他方案”）。

## 1. 原理

- 库：`@azure/identity` 的 `InteractiveBrowserCredential`，底层是 MSAL Node。
- 协议：OAuth 2.0 **授权码流程 + PKCE**（公共客户端，无需 client secret）。
- 回调：MSAL 在 `http://localhost:<随机端口>` 临时监听，收到授权码后关闭。因此**浏览器必须和进程在同一台机器上**。
- 客户端应用：不传 `clientId` 时使用 Azure SDK 的默认公共客户端（Microsoft 第一方多租户应用），**无需自己注册应用**。
- 令牌：**委托用户令牌**，`oid/upn` 是登录者本人；资源是否放行取决于**该用户在目标资源上的 Azure RBAC**。

```mermaid
sequenceDiagram
  participant UI as 本地 UI
  participant S as 本地进程
  participant B as 系统浏览器
  participant E as Entra ID
  UI->>S: 请求开始登录
  S->>S: 在 localhost 随机端口临时监听
  S->>B: 打开授权 URL（code + PKCE）
  B->>E: 用户登录（MFA / 条件访问在此完成）
  E->>B: 重定向到 localhost?code=...
  B->>S: 回调收到 code
  S->>E: code + PKCE verifier 换令牌
  E->>S: access token（+ refresh token，仅内存）
  UI->>S: 轮询状态直到 connected
```

## 2. 常用 scope

| 目标 | scope |
|---|---|
| Foundry / Azure AI 推理（`*.services.ai.azure.com`） | `https://ai.azure.com/.default` |
| Azure OpenAI 经典端点（`*.openai.azure.com`） | `https://cognitiveservices.azure.com/.default` |
| ARM 管理面 / Cost Management | `https://management.azure.com/.default` |

不同 scope 是不同令牌；同一个 credential 可以分别获取。

## 3. 所需权限（容易混淆）

- 能登录 ≠ 有权限。用户需要在目标资源上有对应 RBAC：
  - 推理：*Cognitive Services User* / *Cognitive Services OpenAI User* / *Azure AI User* 等数据面角色。
  - 资源盘点：*Reader*。
  - 费用：*Cost Management Reader* 或 *Reader*。
- 管理面权限与推理（数据面）权限相互独立，必须分别授予。

## 4. 最小实现（TypeScript）

```typescript
import { InteractiveBrowserCredential, type AccessToken } from '@azure/identity';

type State = 'disconnected' | 'pending' | 'connected' | 'failed';

/** 单用户本地登录：令牌只在内存；重新登录会丢弃旧尝试的迟到结果。 */
export class BrowserLogin {
  private credential?: InteractiveBrowserCredential;
  private pending?: AbortController;
  private generation = 0;
  private cache = new Map<string, AccessToken>();
  state: State = 'disconnected';
  message?: string;

  private readonly tenantId: string;
  private readonly loginHint?: string;
  constructor(tenantId: string, loginHint?: string) { this.tenantId = tenantId; this.loginHint = loginHint; }

  start(scope: string): void {
    if (this.pending) throw new Error('Login already in progress');
    const controller = new AbortController();
    const generation = ++this.generation;
    this.pending = controller;
    this.state = 'pending';
    const timer = setTimeout(() => controller.abort(), 10 * 60_000);
    void (async () => {
      try {
        // 每次登录新建实例，避免复用旧缓存；不自动弹窗，只在显式 authenticate 时打开浏览器。
        const credential = new InteractiveBrowserCredential({
          tenantId: this.tenantId,
          loginHint: this.loginHint,
          disableAutomaticAuthentication: true,
        });
        await credential.authenticate(scope, { abortSignal: controller.signal });
        const token = await credential.getToken(scope, { abortSignal: controller.signal });
        if (!token?.token) throw new Error('Missing access token');
        if (generation !== this.generation) return;
        this.credential = credential;
        this.cache.clear();
        this.state = 'connected';
        this.message = undefined;
      } catch (error) {
        if (generation !== this.generation) return;
        this.state = 'failed';
        const code = /\bAADSTS\d{5,}\b/.exec(error instanceof Error ? error.message : '')?.[0];
        this.message = code ? `Entra 登录失败（${code}）` : '登录失败或已取消';
      } finally {
        clearTimeout(timer);
        if (generation === this.generation) this.pending = undefined;
      }
    })();
  }

  cancel(): void {
    if (!this.pending) return;
    this.generation++;
    this.pending.abort();
    this.pending = undefined;
    this.state = this.credential ? 'connected' : 'disconnected';
  }

  disconnect(): void {
    this.cancel();
    this.credential = undefined;
    this.cache.clear();
    this.state = 'disconnected';
  }

  /** 返回 Authorization 头；到期前 60 秒续期（MSAL 用内存中的 refresh token 静默续期）。 */
  async authorization(scope: string, signal?: AbortSignal): Promise<string> {
    if (!this.credential) throw Object.assign(new Error('Sign-in required'), { status: 401 });
    const saved = this.cache.get(scope);
    if (saved && saved.expiresOnTimestamp - Date.now() > 60_000) return `Bearer ${saved.token}`;
    const token = await this.credential.getToken(scope, { abortSignal: signal });
    if (!token?.token) throw Object.assign(new Error('Sign-in required'), { status: 401 });
    this.cache.set(scope, token);
    return `Bearer ${token.token}`;
  }

  /** 上游返回 401 时调用：不自动重试，标记失败并要求重新登录。 */
  rejected(scope: string): void {
    this.cache.delete(scope);
    this.state = 'failed';
    this.message = '上游拒绝了令牌（401），请重新登录';
  }
}
```

使用：

```typescript
const login = new BrowserLogin('<tenant-id>');
login.start('https://ai.azure.com/.default');          // UI 按钮触发
// ……UI 轮询 login.state 直到 'connected'
const res = await fetch(endpoint, {
  method: 'POST',
  headers: { authorization: await login.authorization('https://ai.azure.com/.default'), 'content-type': 'application/json' },
  body: JSON.stringify(payload),
});
if (res.status === 401) login.rejected('https://ai.azure.com/.default');
```

## 5. 多账号 / 多订阅隔离

- **每个身份一个 credential 实例 + 一个令牌缓存**（例如按“租户 + 订阅”建一个连接）。
- 某个连接失败时**不回退**到其他连接或默认身份，直接返回 401 提示该连接重新登录，避免用错账号、记错费用。
- 只持久化租户 ID、订阅 ID、显示名、`loginHint`；**令牌不落盘**。

## 6. 与 Azure CLI 并存

- 默认可用 `AzureCliCredential`（借用 `az login`）。
- 注意：`AzureCliCredential` 的 `tenantId` 与 `subscription` **不能同时传**（az 报 “Please specify only one of subscription and tenant”）；按订阅取令牌时只传 `subscription`。
- 一旦浏览器登录成功，就固定使用该身份；断开后**不要静默退回 CLI**，避免身份悄悄切换。

## 7. 安全要点清单

- [ ] 固定 `tenantId`，不使用 `common/organizations`。
- [ ] `disableAutomaticAuthentication: true`：只在用户显式点击时打开浏览器，后台调用不会弹窗。
- [ ] 令牌只在内存；不写日志、不返回给前端、不写入配置文件。
- [ ] 日志只记录 `AADSTS` 错误码，不记录完整错误文本（可能含令牌或个人信息）。
- [ ] 登录超时（如 10 分钟）与取消；用 generation 计数丢弃过期结果。
- [ ] 上游 401 不自动重试，提示重新登录。
- [ ] 本地触发登录的接口本身也要鉴权，并只监听 `127.0.0.1`。

## 8. 局限

1. 单用户：一个进程一个身份，所有调用方共享。
2. 浏览器必须在本机；进程重启后需重新登录（未启用持久化缓存）。
3. 借用 Microsoft 公共客户端：无法定义自己的 App Role、同意范围；登录日志显示的是该第一方应用名。
4. 用户需自己拥有目标资源的 RBAC。

## 9. 何时改用其他方案

| 需求 | 方案 |
|---|---|
| 想在登录日志/同意页显示自己的应用、定义 App Role | 自己注册公共客户端应用，传 `clientId` + 重定向 `http://localhost` |
| 重启后免登录 | `@azure/identity-cache-persistence`（使用系统安全存储） + `authenticationRecord` |
| 无浏览器的机器（SSH、容器） | `DeviceCodeCredential` |
| Windows 上与系统账号集成 | WAM broker（`@azure/identity-broker`） |
| 多用户在线服务 | 前端 OIDC 登录 + 后端校验**面向本服务的** Access Token（issuer/audience/tenant/scope/role）；服务访问 Azure 用**托管身份**，不要转发用户令牌 |
| 后台任务/CI | 托管身份或工作负载身份联合，不用交互式登录 |

## 参考

- Azure Identity for JS：InteractiveBrowserCredential
- Microsoft 身份平台：授权码流程 + PKCE
- Azure AI Foundry / Azure OpenAI：基于角色的访问控制
