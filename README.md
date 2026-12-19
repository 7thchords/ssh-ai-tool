# SSH AI · 受控运维助手

选一台服务器，选只读、手动模式或完全权限，然后用自然语言让它诊断或修改。所有 SSH 操作都由后端执行，AI 只负责提议；手动模式下写操作需要你逐条确认。

- 桌面端：Electron（内嵌 Fastify，只监听 `127.0.0.1`）
- 前端：React + TypeScript + Vite
- 后端：Node + Fastify + ssh2
- 模型：任何 OpenAI 兼容接口；要执行 SSH 操作需要支持 tool calling。默认预置 DeepSeek，也支持本地 vLLM
- 对话排版：AI 回答支持 Markdown 标题、加粗、行内代码和代码块渲染，代码块带一键复制
- 界面主题：保留暗色主题，新增白底黑字的亮色主题，侧边栏底部可切换，选择会记住
- 权限预检：每轮发送后先确认当前只读/读写模式，再让模型分析；历史消息会带上当时模式，避免被旧回答误导
- 权限模式：只读 / 手动模式 / 完全权限。手动模式下读取类命令自动执行、写操作确认；完全权限下所有操作不再确认，灾难性命令仍会拒绝
- 只读识别：读写模式下手动模式自动识别 sudo -n、管道、组合命令、2>&1 和临时文件重定向，不弹确认
- 历史上下文：点击“历史对话”加载出来的条目会自动关联，后续发送消息时一起提供给模型
- 单次分析最长 5 分钟，超时自动终止并解锁输入框；不限制工具调用次数，检测到工具结果没有新信息时会停止轮询并要求模型总结
- 任务停止：模型或工具卡住时可停止当前任务，保留已有对话，输入框立即恢复，可继续发送新消息

源码结构和数据流说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

![只读诊断](docs/screenshots/02-readonly.png)

更多截图：[空对话](docs/screenshots/01-chat.png) · [写操作审批](docs/screenshots/03-approval.png) · [审批后](docs/screenshots/04-approved.png) · [机器管理](docs/screenshots/05-machines.png) · [模型设置](docs/screenshots/06-settings.png)

## 语音输入

- 在对话输入框右下角点击麦克风开始录音，再次点击结束。默认使用 Sherpa-ONNX 的 X-ASR 中英双语 INT8 模型实时转文字。识别结果可以编辑，手动发送才会执行运维任务。
- 在侧边栏「语音设置」可测试本地识别、更换兼容的流式 Transducer ONNX 模型目录，或切换到 OpenAI 兼容的音频转写 API（结束录音后上传音频）。
- 默认模型位于项目的 .tools/speech-models 下，安装后本地识别不需要网络或 API Key。未安装时可在语音设置中下载；语音配置保存到数据目录中的 voice.json，云端密钥仍保存在加密凭据文件中。
- 语音录音不写入对话历史；每次录音最长约 2 分钟，识别结果随用户草稿处理。

## 快速开始

要求 Node.js 20+ 和 pnpm。

```bash
pnpm install
pnpm build
pnpm app          # 打开桌面窗口
```

Windows 上装好依赖并构建后，直接双击 **`启动 SSH AI.vbs`** 即可；启动时不需要 Node，也不会出现命令行窗口。

## 双击启动（Windows）

项目根目录有两个启动文件：

- **启动 SSH AI.vbs**：双击启动，没有命令行窗口。缺 Electron 运行时或还没构建时，会弹中文提示告诉你要执行什么。
- **launch.cmd**：排错用。直接运行会显示“缺依赖 / 还没构建”这类错误；运行期的问题看 `userdata\logs` 和 `userdata\startup.log`。

注意：

- 不要只把 `.vbs` 文件复制到桌面，它按自身位置找项目目录。要放桌面就右键 → 发送到 → 桌面快捷方式。
- 整个 `ssh-ai` 目录可以整体移动或改名，快捷方式需要重新指向，vbs 本身不用改。
- 启动脚本直接调用 `node_modules\electron\dist\electron.exe`，不依赖 Node 或 pnpm。
- 启动参数可以用环境变量调整，见下方环境变量表；默认关闭 Chromium 沙箱，显卡异常时设 `SSH_AI_DISABLE_GPU=1`。

只想用浏览器：

```bash
pnpm build
pnpm start        # http://127.0.0.1:3060
```

## 第一次使用

1. **凭据**：创建两个账号的凭据（只需要用户名 + 密码或私钥）
   - 只读账号（例如 `ai_ro`，无 sudo）
   - 读写账号（你自己的运维账号）
2. **机器**：填写主机、端口，绑定上面的两个凭据
3. **模型设置**：DeepSeek 已经预置好，填入 API Key 即可；以后加 vLLM 时再新增一个接口
4. **对话**：选机器 → 选只读/读写 → 输入需求 → 发送（只读直接执行，读写会再确认一次）

## 对话记录与问题汇总

每轮 AI 回答完成后会自动归档，不需要手动保存。

- **对话记录**：按机器分文件夹，再按天存放；没有对话就不生成文件。跨 0 点的对话会按消息时间拆到两天，第二天文件会带上“前日续接”标记。
- **多选**：在“对话”页勾选 AI 回答，或在“对话记录”页勾选归档回答。勾选回答时会自动带上它之前的用户问题、命令和结果，命令本身不需要单独勾选。
- **连续选择**：只能选同一个会话内相邻的若干轮，中间不能跳过，也不能跨会话。
- **历史对话**：对话页顶部可以每次加载 5 条之前的对话，继续加载更早的；历史只用于查看和勾选，不会进入当前 AI 的上下文。
- **总结问题**：选好后点“总结问题”，生成一条问题汇总。汇总长度按实际内容决定，包含现象、原因和解决方案。
- **去重**：同一条 AI 回答只能汇总一次；如果选中的回答已经汇总过，会红色震动并提示，可跳转到已有问题。
- **问题汇总**：三列列表（日期、总结、操作）；日期取所选对话中最早的一天；总结默认最多 3 行，超出可展开；“详情”跳到对话记录，并带“返回问题汇总”。
- **删除汇总**：删除后，关联的对话可以重新勾选总结。

归档文件在 `userdata\data\archive\<机器名>-<机器ID>/<YYYY-MM-DD>.json`。文件里包含用户问题、命令、结果和 AI 回答，属于本地敏感数据。

## 在目标机上准备只读账号

建议每台被管机器额外建一个 `ai_ro`，读写模式继续用你现有的账号。

先在 Windows 上生成密钥（私钥留在本机）：

```powershell
ssh-keygen -t ed25519 -C "ssh-ai-ro" -f "$env:USERPROFILE\.ssh\ai_ro_ed25519"
Get-Content "$env:USERPROFILE\.ssh\ai_ro_ed25519.pub"
```

提示 passphrase 时直接两次回车——应用暂不支持带口令的私钥。

把输出的公钥贴到下面 `authorized_keys` 的位置。

Ubuntu / Debian：

```bash
sudo adduser --disabled-password --gecos "" ai_ro
sudo install -d -m 700 -o ai_ro -g ai_ro /home/ai_ro/.ssh
sudo -u ai_ro sh -c 'cat >> /home/ai_ro/.ssh/authorized_keys' <<'EOF'
ssh-ed25519 AAAA...你刚才复制的公钥...
EOF
sudo -u ai_ro chmod 600 /home/ai_ro/.ssh/authorized_keys
sudo usermod -aG adm,systemd-journal ai_ro
```

CentOS / RHEL：

```bash
sudo useradd -m -s /bin/bash ai_ro
sudo passwd -l ai_ro
sudo install -d -m 700 -o ai_ro -g ai_ro /home/ai_ro/.ssh
sudo -u ai_ro sh -c 'cat >> /home/ai_ro/.ssh/authorized_keys' <<'EOF'
ssh-ed25519 AAAA...你刚才复制的公钥...
EOF
sudo -u ai_ro chmod 600 /home/ai_ro/.ssh/authorized_keys
sudo usermod -aG adm,systemd-journal ai_ro
sudo restorecon -Rv /home/ai_ro/.ssh
```

不要给 `ai_ro` 任何 sudo 权限，也不要加入 `docker`、`lxd`、`wheel`/`sudo` 组——`docker` 组等价于 root。读不到 root 日志时，让 AI 如实报告即可。

> 只读的强度取决于目标机文件权限：如果 `/etc` 下有 others 可写、又被 root 或服务信任的文件，`ai_ro` 仍然能改。建议定期用 `find / -xdev -type f -perm -0002` 审计。

## 模式与安全

每次发送消息时模式被锁定，本次任务全程使用同一个账号；SSH 连接在空闲 45 秒后自动关闭，切换模式会使用另一条连接。

| 层 | 只读模式 | 读写模式 |
| --- | --- | --- |
| 系统提示 | 只能诊断 | 可以修改，先说明再执行 |
| 工具集 | 不提供写文件工具 | 提供写文件工具 |
| 策略闸门 | 只读命令白名单，拒绝提权、重定向、命令替换 | 风险分级，写操作逐条审批 |
| 登录账号 | `ai_ro` | 你的运维账号 |

只读模式即使模型被日志内容诱导，也无法通过登录账号修改系统配置或服务。这个保证的前提是：目标机上没有 `ai_ro` 可写、又被 root 或服务信任的文件。world-writable 的配置、脚本、目录会打破这个前提，建议定期审计。

> 模型接口会收到工具输出。使用 DeepSeek 等云端 API 时，命令结果和日志会离开本机；敏感环境优先使用本地 vLLM，或者只给只读账号最小权限。

读写模式下 `rm -rf /`、`mkfs`、`dd` 写裸设备、关机等操作会被直接拒绝。

## 数据与密钥

- 桌面端数据（vbs / `pnpm app`）：`ssh-ai\userdata\data`
- 命令行 `pnpm start`：项目下的 `data/`
- `db.json`：机器、凭据元数据、会话、审计流水、对话归档索引和问题汇总
- `archive/`：按机器和日期归档的对话明细
- `secrets.json` + `secrets.key`：SSH 密码/私钥、API Key，AES-256-GCM 加密
- 日志：`userdata\logs\launcher.log`（启动器）、`userdata\startup.log`（主进程）

`userdata` 跟着项目目录走，整个文件夹拷走数据也在。想换位置可以设 `SSH_AI_USER_DATA_DIR`。

> 不要把 `userdata/`、`data/`、`data-test/`、`.kt/` 提交到 Git。`userdata` 里有本机的 SSH 凭据、API Key 加密文件和浏览器缓存，`.kt` 是测试用私钥。

这是单机个人工具的防护级别，后续可以替换为 Electron `safeStorage` / 系统钥匙串。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `SSH_AI_DATA_DIR` | 覆盖数据目录 |
| `SSH_AI_PORT` | 命令行模式监听端口，默认 3060 |
| `SSH_AI_USER_DATA_DIR` | 覆盖 Electron 的 userData 目录 |
| `SSH_AI_USE_SANDBOX=1` | 打开 Chromium 沙箱（默认关闭，见下方说明） |
| `SSH_AI_DISABLE_GPU=1` | 关闭 GPU 加速，显卡/远程桌面环境异常时用 |
| `SSH_AI_LOG_LEVEL` | 日志级别，命令行默认 `info`，桌面端默认 `warn` |
| `SSH_AI_RUN_TIMEOUT_MS` | 单次分析超时时间，默认 `300000`（5 分钟） |
| `SSH_AI_SMOKE=1` | 启动后自动退出，用于自检 |
| `HTTPS_PROXY` / `HTTP_PROXY` | 模型请求使用的 HTTP/HTTPS 代理；未设置时 Windows 会自动读取系统代理 |

模型请求（DeepSeek/Gemini/vLLM 等）会走系统代理或 `HTTPS_PROXY`/`HTTP_PROXY`；`localhost`、`127.0.0.1` 和 `NO_PROXY` 中的地址会直连。Windows 下如果浏览器能访问外网、但 Node 直连失败，通常就是因为浏览器走了系统代理，这个工具会自动使用同一代理。

默认关闭 Chromium 沙箱：部分 Windows 环境（含这台机器）下沙箱初始化失败会让 Electron 在创建窗口前直接退出，且没有任何提示。这个工具只加载本机 `127.0.0.1` 的页面，渲染进程也关闭了 Node 集成，个人使用可以接受。介意的话设 `SSH_AI_USE_SANDBOX=1`。

## 双击没反应怎么排查

1. 先运行 `launch.cmd`，看是否提示缺依赖或还没构建
2. 看 `userdata\logs\launcher.log` 和 `userdata\startup.log`，能定位是启动器没跑、Electron 没起来，还是服务启动失败
3. 如果日志里出现 GPU 相关崩溃，设 `SSH_AI_DISABLE_GPU=1` 再试
4. 如果 `.vbs` 完全没反应（系统可能禁用了 Windows Script Host），直接用 `launch.cmd`，或者给它建快捷方式

## 审计

每轮任务会写入 `runs`、`toolCalls` 和 `turns`：模式、账号、命令、退出码、耗时、是否审批。`turns` 同时用于“对话记录”和问题汇总；“对话记录”和“问题汇总”页面可以直接查看归档结果。

## 开发

```bash
pnpm dev:server   # Fastify on 3060
pnpm dev:web      # Vite on 5173，代理 /api
pnpm test         # 只读/读写策略 + 跨天归档单测
```

本地联调不需要真实服务器：

```bash
node scripts/mock-ssh.mjs     # 127.0.0.1:2222  tester/test
node scripts/mock-llm.mjs     # 127.0.0.1:4010/v1
node scripts/smoke-chat.mjs ro "看看负载"
node scripts/smoke-approval.mjs
node scripts/smoke-records.mjs  # 归档、历史、总结、去重、删除
```

## 已知限制

- 私钥暂不支持 passphrase
- 只读命令白名单覆盖常见诊断命令，遇到缺失可以补 `server/src/ssh/policy.ts`
- 读写模式下修改 `/etc` 等 root 文件需要 `sudo tee`，会走审批
- 交互式命令（vim、top 交互模式、`crontab -e`、`tail -f`）会被拒绝
- 问题汇总的多选只支持同一会话内连续回答，不能跨会话拼选
- 历史对话每次加载 5 条，归档按消息发生时间拆分跨天对话
- 尚未做安装包（electron-builder），目前用 `启动 SSH AI.vbs`、`launch.cmd` 或 `pnpm app` 启动
