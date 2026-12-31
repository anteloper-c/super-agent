# 本机统一任务 API v1

这是 `feature/unified-task-api` 的实验接口。笔记应用、桌面客户端、CLI 和脚本共用同一协议。GitHub 与飞书各自处理身份、事件和回执，随后进入同一个工单引擎。明确的本地派单经权限检查直接创建工单，省去主调度的意图判断。任务仍受宿主已配置的仓库、模型提供方、Worker 权限和团队指令约束，执行可能修改文件、推送代码或产生模型费用。

## 两条发布线

| 分支 | 用途 | 变更方向 |
| --- | --- | --- |
| `feature/cross-platform` | 稳定发布基线，保留当前桌面控制与 GitHub、飞书入口 | 通用修复优先在这里完成，验证后单向合入实验分支 |
| `feature/unified-task-api` | 隔离验证多客户端任务接口和兼容路由 | API 改动留在此处，禁止整分支回合到稳定版 |

每次发布记录两个分支的提交号，使用 `git merge-base --is-ancestor feature/cross-platform feature/unified-task-api` 判断实验线是否包含稳定线最新提交。若实验线先修复通用问题，只挑选经审阅的独立修复回移。两条线分别构建、打包、验收。稳定版发布时检查未引入 API 注册、客户端环境变量或 API 数据依赖。不得用强制推送互相覆盖。

- 实验实例使用独立的 DSH_HOME、profile、空 stateDir、工作目录、回环端口和控制目录。原配置及原库保留。实验版的状态标记与稳定版不兼容，即使未启用 API 也不能直接替换插件。
- 首次启动保持暂停。先检查实例身份、仓库、Worker 和账号权限。试用 API 时保持 GitHub 和飞书接单关闭，避免两个实例消费相同事件。空库不继承去重。Flinro 仍需使用[独立配置](../examples/flinro.cordis.patch.yml)，不导入旧任务。
- 回滚时禁用实验客户端提交，核对未完成任务和外发记录，安全停机后保留实验库。稳定版使用原包、原 profile 和原库。不要将实验库复制回去或自动跨实例重发请求。已经执行的外部操作须单独核对。

## 认证与权限

仅用于可信单用户机器的原生客户端。保持 DSH 原生认证和回环监听，不转发端口。实例仅保存令牌摘要。每个客户端用独立的高强度随机令牌，保存在自己的安全存储中。不要在笔记、同步设置、日志、URL 或源码中写入令牌。客户端身份由服务端从凭据解析，不能随请求指定。

使用 Windows 通用桌面启动器时，可将下方数组作为实例目录 `host-pins.json` 的可选字段 `taskClients`。只写入经过审阅的身份、摘要、权限和模型别名，不写令牌。变更后需要更新该实例注册项的 `pinsSha256`。省略该字段时，启动器不会从父进程继承任何客户端授权。旧版启动器不读取这个字段。

通过宿主环境变量 `DSH_SUPERAGENT_TASK_CLIENTS` 提供 JSON 数组。下例只说明字段，摘要和模型提供方均为无效占位符。

```json
[{
  "id": "client-editor",
  "sha256": "<64 hex characters of SHA-256 over the UTF-8 bearer token>",
  "permissions": ["read", "create", "message", "stop", "retry"],
  "models": [{"alias":"fast","route":{"provider":"<provider>","model":"<model>"}}]
}]
```

令牌格式为 32 至 128 位 URL 安全字符。可使用 32 字节随机值的不带填充 base64url 表示。最多 64 个身份。身份以 `client-` 开头。重复身份、重复摘要或错误配置将关闭任务接口。修改宿主配置需重启。另在本机派单来源的策略中把对应身份写入 `policy.sources.direct.allowed`，例如 `[{"id":"client-editor"}]`。来源与策略双重控制，撤销后拒绝新请求，不会自动终止已接工单。轮换令牌时保留同一身份可继续访问其历史任务，禁止将身份重新分配给另一用户。

| 权限 | 能力 |
| --- | --- |
| `read` | 必需。查看自己的 API 工单、结果和进度 |
| `create` | 在实例已绑定仓库中派单 |
| `message` | 给自己的未结束任务追加指令或回答 |
| `stop` / `retry` | 停止自己的工单，或重试符合条件的工单 |
| `read:any` | 查看本库所有 API 工单，包括兼容入口创建的工单 |
| `stop:any` | 需同时授予 `read:any`。可停止所有 API 工单 |

接口不提供系统配置写入或其他来源的工单管理。管理面板、主会话与本机操作员仍在可信边界内。客户端授权无法隔离有共享文件系统、命令行或管理面板访问权的进程。互不信任的租户应使用不同宿主与存储。

## 请求与响应

请求目标为实例的 `http://127.0.0.1:<port>`。禁止代理和重定向。每次请求都带 `Authorization: Bearer <token>` 和 `X-Orchestrator-Request: 1`。POST 使用 `Content-Type: application/json`。Host 只能是相同端口的 127.0.0.1 或 localhost。原生客户端可省略 Origin，若提供则必须为同源。没有面向跨域网页的例外。旧接口见[兼容协议](direct-task-api.md)。

| 方法与路径 | 用途 |
| --- | --- |
| GET `/api/v1/capabilities` | 身份、权限、可选模型别名、宿主配置和暂停状态 |
| POST `/api/v1/tasks` | 创建任务。首次 201，相同请求重投 200 |
| GET `/api/v1/tasks?offset=0&limit=25` | 从新到旧分页，返回 tasks 和 nextOffset。每页 1 到 100 条 |
| GET `/api/v1/tasks/{id}` | 当前工单快照 |
| GET `/api/v1/tasks/{id}/events` | 工单和历次派工的时间线，含各次最新报告状态。按快照刷新，不保留每次进度覆盖前的内容 |
| GET `/api/v1/tasks/{id}/result` | 最新派工、报告、待回答问题、PR 编号、结束状态 |
| POST `/api/v1/tasks/{id}/messages` | 追加 `{"requestId":"msg-1","text":"采用第二种方案"}` |
| POST `/api/v1/tasks/{id}/stop` | 人工终止，提交 `{"requestId":"stop-1"}` |
| POST `/api/v1/tasks/{id}/retry` | 仅失败、阻塞或投递失败且仍可重试的工单，提交 `{"requestId":"retry-1"}` |

创建时必填 requestId 和 instruction。客户端可选用服务端为它配置的模型别名，默认沿用执行器配置。只在新建 Worker 会话时初始化模型。元数据用于关联客户端记录，勿存放秘密。上下文会随任务交给模型。

```json
{
  "requestId": "example-001",
  "title": "调整示例布局",
  "instruction": "把操作按钮放到页脚",
  "context": [{"type":"text","content":"保持键盘操作顺序"}],
  "execution": {"model":"default"},
  "metadata": {"reference":"demo"}
}
```

- 在发送前持久保存请求 ID 和原文。一个客户端的每个新操作用不同 ID，网络错误后原样重发。重复操作返回当前快照和 reused 标志，参数发生冲突返回 409。幂等记录只在本库内生效，外部动作仍有各自的失败和重试语义。
- taskId 标识工单，assignment.id 变化意味着进入新一次派工。轮询时整体替换快照。报告和问题作为不可信文本显示。失败与等待报告不返回内部诊断。停止后的工单不接受新输入或重试。暂停处理允许排队，桌面暂停接单则阻止新派单、追加和重试。
- 请求体上限 128 KiB。指令与拼接后的文本上下文合计最多 32,000 个 UTF-16 代码单元。每工单最多 128 条追加消息，每条最多 8,000 个代码单元。消息进入工单队列不等于 Worker 已读取。
- 400 表示参数错误，401 表示认证失败，403 表示权限不足，404 表示未启用、不可见或不存在，409 表示状态或幂等冲突，429 表示容量不足，503 表示宿主未就绪。任务上限和详细状态见兼容协议。客户端不应自动用新 ID 重投。
