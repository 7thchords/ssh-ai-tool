# 源码结构

本文是当前代码的整体说明，方便二次开发和代码审阅。运行方式和安全说明见根目录 [README.md](../README.md)。

## 1. 项目定位

SSH AI运维平台在本机运行，提供 AI 对话和交互式 SSH 终端。

- 选择一台受管机器
- 在对话框里用自然语言描述问题
- AI 通过 SSH 执行诊断命令；读写模式下可以修改，但写操作逐条审批
- 只读模式使用独立的 `ai_ro` 操作系统账号，物理上限制写操作
- 完成的对话按机器和日期归档，可人工多选连续回答生成问题汇总

## 2. 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面壳 | Electron 33 |
| 前端 | React 18 + TypeScript + Vite |
| 后端 | Node 20 + Fastify 5 |
| SSH | ssh2，交互式终端使用 xterm.js 和本机 WebSocket |
| 模型 | OpenAI 兼容接口，支持 tool calling；默认 DeepSeek，可选本地 vLLM |
| 存储 | JSON 文件 + AES-256-GCM 加密的 secrets 文件 |
| 归档 | 每台机器、每天一个 JSON 文件 |

## 3. 目录结构

```text
ssh-ai/
  electron/
    main.cjs                 Electron 主进程，启动内嵌 Fastify
  server/
    src/
      index.ts               startServer()，注册路由、静态资源、监听 127.0.0.1
      context.ts             AppContext、账号解析、secret key 规则
      store.ts               db.json 读写
      secrets.ts             AES-256-GCM secrets
      archive.ts             对话归档、跨天拆分、记录树读取
      types.ts               Machine/Credential/Provider/Turn/Issue 等类型
      agent/
        llm.ts               OpenAI 兼容流式调用与 tool call 解析
        loop.ts              多步 agent 循环、工具执行、审批、事件
        prompt.ts            只读/读写系统提示
        tools.ts             ssh_run / read_file / write_file 工具定义
        summarize.ts         问题汇总的一次性 LLM 调用
        types.ts             AgentEvent、ApprovalRequest、AuditRecord
      ssh/
        manager.ts           ssh2 连接池、命令执行、文件读写、指纹
        policy.ts            只读白名单、读写风险分级、危险命令拦截
      routes/
        chat.ts              SSE 对话、审批、取消、run 记录
        machines.ts          机器 CRUD、连接测试、指纹重置
        credentials.ts       凭据 CRUD
        providers.ts         模型接口 CRUD、连通性测试
        records.ts           对话记录树/日文件/历史/按 run 取对话
        issues.ts            问题汇总列表、生成、删除、去重
    test/
      policy.test.mjs        只读/读写策略测试
      archive.test.mjs       跨 0 点归档测试
  web/
    src/
      App.tsx                侧边栏、页面切换、问题/记录跳转
      api.ts                 fetch 封装、ApiError、SSE 解析
      selection.ts           同一会话内连续多选规则
      pages/
        ChatPage.tsx         对话、历史加载、勾选、总结、审批
        RecordsPage.tsx      机器/日期树、归档对话、详情模式
        IssuesPage.tsx       三列问题列表、展开、删除、详情
        MachinesPage.tsx     机器管理
        CredentialsPage.tsx  凭据管理
        SettingsPage.tsx     模型设置
      components/
        Modal.tsx
        MarkdownContent.tsx AI 回答的 Markdown 渲染（标题/加粗/代码，代码块一键复制）
        TurnTranscript.tsx   归档对话卡片（用户/命令/回答/勾选）
      styles.css
  scripts/                   启动、mock、冒烟测试、截图脚本
  docs/screenshots/          README 截图
```

## 4. 运行时结构

```text
Electron main
  -> startServer({ port: 0 })
  -> Fastify on 127.0.0.1:<随机端口>
  -> 浏览器窗口加载 http://127.0.0.1:<port>
```

- 服务只监听 `127.0.0.1`
- 渲染进程关闭 Node 集成
- 默认关闭 Chromium 沙箱（Windows 兼容性），可用 `SSH_AI_USE_SANDBOX=1` 打开
- 桌面端数据目录是 Electron `userData/data`，由启动器固定到项目 `userdata/`

## 5. 一次对话的流程

1. 前端 `POST /api/chat`（机器、模型、模式、权限模式、消息、可选 sessionId、可选 contextTurnIds）
2. 服务端创建/复用 `Session`，创建 `RunRecord` 和 `Turn`
3. 服务端把历史消息标注当时模式和权限模式；`runAgent` 在历史之后、当前用户消息之前注入“本轮权限预检”（当前只读/手动模式/完全权限、允许的操作，以及不得从历史推断当前模式）。AI 单条 SSH 操作默认限时 5 分钟（`SSH_AI_COMMAND_TIMEOUT_MS` 可覆盖），手动终端独立保持连接。同一只读命令返回的结果如果只有 AGE、时间、耗时等非关键变化，会被判断为没有新信息：注入“停止轮询”提示，并在下一次模型调用时移除工具，强制模型基于现有证据给出最终结论
4. 模型返回工具调用：
   - `ssh_run`：SSH 执行命令
   - `read_file`：读文件
   - `write_file`：写文件（仅读写模式）
5. 工具调用先过 `policy.ts`：
   - 只读模式命中白名单才执行
   - 读写手动模式：解析 sudo -n、timeout 等包装、管道/组合命令、命令替换、循环和安全重定向；只读命令直接执行，写操作通过 `approval_required` 事件等待前端确认
   - 读写完全权限：写操作自动放行，不产生审批事件；灾难性/交互式命令仍会被拒绝
   - 危险命令直接拒绝
6. 执行结果通过 `onAudit` 写入 `toolCalls`，同时追加到 `Turn.events`
7. 模型给出最终回答，服务端写 `messages`、结束 `Turn`
8. `archiveTurn` 把本轮按事件时间拆到机器/日期 JSON 文件
9. 前端收到 `done`，结束本轮

问题汇总不是自动的：

1. 用户在对话页或对话记录页勾选连续 AI 回答
2. 前端 `POST /api/issues/summarize`，只传 `runIds`
3. 服务端校验：同一机器、同一会话、连续、已完成、包含用户和 AI
4. 检查 `runIds` 是否已存在于某个 `IssueSummary`，存在则返回 409
5. 用本轮会话的 provider 调一次 LLM，生成问题总结
6. 写入 `IssueSummary`，前端刷新问题列表

## 6. 核心数据模型

| 类型 | 说明 |
| --- | --- |
| `Machine` | 机器地址、端口、只读/读写凭据 ID、OS、指纹 |
| `Credential` | SSH 用户名、认证方式、secret 存在加密文件 |
| `Provider` | 模型接口、模型名、温度、是否默认 |
| `Session` | 一次连续对话 |
| `ChatMessage` | 用户消息和最终回答 |
| `RunRecord` | 一轮任务的状态、模式、账号、起止时间 |
| `ToolCallRecord` | 审计：命令、风险、审批、退出码、耗时、输出预览 |
| `Turn` | 归档/多选使用的完整一轮：用户问题 + 工具事件 + 最终回答 |
| `IssueSummary` | 问题汇总：日期、总结、关联 runIds、机器、会话 |

`Turn.events` 是归档的核心，顺序为：

```text
user -> tool... -> assistant
```

## 7. 存储

桌面端：

```text
userdata/
  data/
    db.json                 machines/credentials/providers/sessions/messages/runs/toolCalls/turns/issues
    secrets.json            AES-256-GCM 密文
    secrets.key             本机密钥
    archive/
      <机器名>-<机器ID>/
        machine.json
        2026-12-10.json
        2026-12-11.json
  logs/
```

跨 0 点的对话按事件时间拆分：前一天文件保留用户消息，第二天文件保留后续命令和回答，并带 `continuedFrom/continuedTo`。

## 8. 只读保证

四层：

1. 系统提示：只读模式告诉模型只能诊断
2. 工具集：只读模式不提供 `write_file`
3. 命令策略：`ssh/policy.ts` 白名单，拒绝重定向、命令替换、提权、交互式命令
4. 登录账号：只读模式使用 `ai_ro`，该账号无 sudo

这不是绝对安全边界：world-writable 且被 root/服务信任的文件仍可能被改。README 有审计建议。

读写模式仍然逐条审批；`rm -rf /`、`mkfs`、`dd` 写裸设备、关机等会被策略直接拒绝。

## 9. API 概览

### 对话与审计

- `GET /api/sessions`
- `GET /api/sessions/:id/messages`
- `POST /api/chat`（SSE）
- `POST /api/approvals/:id`
- `POST /api/runs/:id/cancel`
- `GET /api/runs/:id/toolcalls`

### 机器 / 凭据 / 模型

- `GET/POST /api/machines`
- `PUT/DELETE /api/machines/:id`
- `POST /api/machines/:id/test`
- `POST /api/machines/:id/reset-fingerprint`
- `GET/POST /api/credentials`
- `PUT/DELETE /api/credentials/:id`
- `GET/POST /api/providers`
- `PUT/DELETE /api/providers/:id`
- `POST /api/providers/:id/test`

### 对话记录 / 历史

- `GET /api/records/tree`
- `GET /api/records/day?machineId=&date=`
- `GET /api/records/turns?runIds=`
- `GET /api/history?machineId=&limit=5&before=&excludeSessionId=`

### 问题汇总

- `GET /api/issues`
- `GET /api/issues/:id`
- `POST /api/issues/summarize`（409 表示已有汇总）
- `DELETE /api/issues/:id`

## 10. 前端状态

- `App.tsx` 让 `ChatPage` 常驻，只切换显示，保证输入框、消息、会话和运行中的任务不被卸载
- 主题通过 `html[data-theme='light'|'dark']` 切换，暗色为默认，侧边栏底部按钮切换并用 `localStorage` 记住选择
- 重启 Electron 后渲染进程状态清空，当前对话为空
- 历史对话通过 `/api/history` 加载，每次 5 条，加载出来的条目会自动关联为上下文；后续发送会带上 `contextTurnIds`，服务端把这些历史对话与当前会话历史一起提供给模型
- 对话页顶部保留“只读 / 读写”两个模式；输入框底部左侧在读写模式下显示“手动模式 / 完全权限”下拉，底部右侧是模型选择与圆形发送箭头；输入框本身不显示边框。手动/完全模式都使用读写账号，完全权限会显示警告条
- 多选单位是 AI 回答；勾选回答自动带上其前面的用户问题和命令，命令没有独立复选框
- 代码块复制按钮由 `MarkdownContent.tsx` 的自定义 `pre` 渲染器提供，聊天消息和历史记录共用
- 只允许同一会话内连续选择；`selection.ts` 负责处理区间和跨会话校验
- 对话页和记录页各自维护选中状态，互不共享
- 任务进行中或卡住时显示“停止”：中止当前 SSE/模型请求、取消后端 run、拒绝待审批工具，将当前回答标记为“已停止”，并立即恢复输入框；旧请求的迟到事件按 stream id 丢弃
- 问题汇总页三列：日期、总结、操作；总结最多 3 行，超出可展开
- 从问题汇总点“详情”进入记录页时带返回按钮

## 11. 测试与开发

```bash
pnpm install
pnpm build
pnpm test
node scripts/mock-ssh.mjs
node scripts/mock-llm.mjs
node scripts/smoke-records.mjs
```

- `policy.test.mjs`：44 条策略断言
- `archive.test.mjs`：跨 0 点拆分
- `smoke-records.mjs`：归档、历史、汇总、去重、删除后重汇总
- `capture-records.cjs`：Electron 端到端 UI 测试（草稿保留、上下文保留、多选、汇总、详情/返回、记录页、历史、重复提示、删除、重启）

## 12. 已知限制

- 本次更新之前的老对话没有 `Turn` 数据，不会自动出现在历史/记录里
- 问题汇总只支持同一会话内连续回答
- 历史每次 5 条
- 私钥不支持 passphrase
- 交互式命令（vim、top 交互模式、`crontab -e`、`tail -f`）会被拒绝
- 归档文件包含命令输出，属于本机敏感数据
- 没有 electron-builder 安装包

## 13. GitHub 上传检查

- `userdata/`、`data*/`、`.kt/`、`.tools/`、`node_modules/`、`dist/` 已在 `.gitignore` 中
- 源码中没有硬编码 API Key 或私钥
- 上传前运行 `pnpm test` 和 `pnpm build`
- 仓库目前没有 `LICENSE`，公开前需要选择 MIT / Apache-2.0 等
