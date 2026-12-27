# SSH AI运维平台

选择一台或多台服务器，用自然语言让 AI 诊断问题、执行运维任务，也可以直接打开独立的 SSH 终端。

- 桌面端：Electron（内嵌 Fastify，只监听 `127.0.0.1`）
- 前端：React + TypeScript + Vite
- 后端：Node + Fastify + ssh2
- 模型：任何 OpenAI 兼容接口；要执行 SSH 操作需要支持 tool calling。默认预置 DeepSeek，也支持本地 vLLM
- 对话排版：AI 回答支持 Markdown 标题、加粗、行内代码和代码块渲染，代码块带一键复制
- 界面主题：保留暗色主题，新增白底黑字的亮色主题，侧边栏底部可切换，选择会记住
- 权限预检：每轮发送后先确认当前只读/读写模式，再让模型分析；历史消息会带上当时模式，避免被旧回答误导
- 权限模式：只读 / 手动模式 / 完全权限。手动模式下读取类命令自动执行、写操作确认；完全权限下所有操作不再确认，灾难性命令仍会拒绝
- 只读识别：读写手动模式自动识别标准 sudo 查询、常见 Kubernetes/Docker/Helm 查询、管道、组合查询和 2>&1。涉及写文件（含临时文件）、执行脚本及无法确认的命令时需要审批。提权查询优先使用 sudo -n。
- 历史对话按最近活动排序，每个对话独立保留消息和命令结果，模型使用当前对话的历史、自动摘要和按需查询能力。
- AI 发起的每条 SSH 命令或文件操作独立计时（默认 5 分钟），单条超时会返回模型继续分析。整个任务没有固定总时限；检测到工具结果没有新信息时会停止轮询并要求模型总结
- 任务停止：模型或工具卡住时可停止当前任务，保留已有对话，输入框立即恢复，可继续发送新消息

源码结构和数据流说明见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

![只读诊断](docs/screenshots/02-readonly.png)

更多截图：[首页](docs/screenshots/01-chat.png) · [写操作审批](docs/screenshots/03-approval.png) · [审批后](docs/screenshots/04-approved.png) · [机器管理](docs/screenshots/05-machines.png) · [模型设置](docs/screenshots/06-settings.png)

## SSH 连接

![多标签 SSH 终端](docs/screenshots/07-terminal.png)

在「机器」的编辑页选择已保存的「SSH 连接账号」。打开「SSH 连接」，点击「＋」选择一台机器。标签上的复制按钮会用相同账号再开一个独立终端。切换到其他页面时连接继续保持，关闭标签即可断开该连接。

拖选文本自动复制，右键向当前光标粘贴。多行内容遵循远端 Shell 或编辑器的粘贴规则。进入 Vim 后，向上滚动可回看并复制之前的命令及输出。滚回底部或按 Esc 返回编辑器，Shift 加滚轮用于翻页。退出 Vim 后恢复命令行。终端颜色和语法高亮取决于远端程序及终端设置。手动输入直接交给服务器，权限由登录账号决定，AI 审批策略仅适用于 AI 工具调用。

### 文件传输（Windows 桌面版）

连接机器后，点击标签栏「复制连接」旁的双向箭头。左侧是本地目录，右侧是当前登录账号可访问的服务器目录。双击目录进入，点击两侧地址栏都能直接输入路径，回车进入，Esc 取消编辑。左侧「选择路径」可浏览本地文件夹，右侧提供桌面、下载、文档等快捷位置。终端里的 cd 和 sudo 不会改变 SFTP 的工作目录或账号。服务器需要启用 SFTP 子系统。

- 选中普通文件，按 Ctrl+C，点击另一侧的目标目录空白处，再按 Ctrl+V。也可以右键点击文件选择「复制」，再在另一侧的目标目录内右键选择「粘贴」。Ctrl、Shift 支持多选。遇到同名文件可覆盖、另存副本或跳过。
- 可在 Windows 资源管理器复制文件，到右侧粘贴上传。也可在右侧复制文件，到桌面或资源管理器粘贴下载。远端文件按需读取，粘贴完成前请保留 SSH 连接和文件传输功能。Windows 构建时会预编译剪贴板助手。系统要求真实文件路径时，会按需在本机临时目录缓存文件。
- 窗口只覆盖 SSH 工作区。右上角最小化可继续传输并回到终端。切换左侧页面会保留窗口。图标蓝色表示已打开，绿色表示传输中，红色表示有失败任务。重新点击图标可查看任务。
- 关闭文件传输会释放此标签的 SFTP 通道。关闭连接、注销或网络断开都会中止该连接的传输。重新连接后需要重新选择文件。当前支持文件多选，文件夹用于浏览。

## 语音输入

- 在对话输入框右下角点击麦克风开始录音，再次点击结束。默认使用 Sherpa-ONNX 的 X-ASR 中英双语 INT8 模型实时转文字。识别结果可以编辑，手动发送才会执行运维任务。
- 在侧边栏「语音设置」可测试本地识别、更换兼容的流式 Transducer ONNX 模型目录，或切换到 OpenAI 兼容的音频转写 API（结束录音后上传音频）。
- 本地模型在应用启动后后台预热并在多次录音之间保留在内存中，每次录音使用独立识别流；麦克风只在录音时打开。切换引擎或退出软件会释放空闲模型。
- 默认模型位于项目的 .tools/speech-models 下，安装后本地识别不需要网络或 API Key。未安装时可在语音设置中下载；语音配置保存到数据目录中的 voice.json，云端密钥仍保存在加密凭据文件中。
- 语音录音不写入对话历史；每次录音最长约 2 分钟，识别结果随用户草稿处理。

## 快速开始

要求 Node.js 20+ 和 pnpm。

```bash
pnpm install
pnpm build
pnpm app          # 打开桌面窗口
```

Windows 上装好依赖并构建后，直接双击 **`启动 SSH AI运维平台.vbs`** 即可；启动时不需要 Node，也不会出现命令行窗口。

## 双击启动（Windows）

项目根目录有两个启动文件：

- **启动 SSH AI运维平台.vbs**：双击启动，没有命令行窗口。缺 Electron 运行时或还没构建时，会弹中文提示告诉你要执行什么。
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

## 对话与机器标签

- 启动后点击首页中央或左侧「新对话」，在弹窗中至少选择一台机器，确认后进入对话。发送首条消息后才保存历史。标题来自首条消息，点击标题旁的「⋯」可以重命名或删除。
- 左侧默认显示最近 6 个对话，可展开全部。点击对话可查看完整消息和命令结果，每轮任务成功完成后，后台按上下文大小判断是否需要增量摘要，并保存摘要进度。继续提问时，短对话携带完整历史（含保存的命令结果），长对话直接使用已保存的摘要和近期原文。支持工具的模型可使用 lookup_history 查询当前对话旧消息和命令结果，也能在后台摘要尚未完成时补查细节。原始历史完整保留。
- 点击对话顶部的机器按钮可勾选或移除机器，确认后立即保存到当前对话。历史内容不变。运行期间锁定范围，切换对话或更换机器后回到只读模式。
- 一轮共用同一权限模式，所选机器分别使用各自的对应账号。缺少账号或机器被删除时，请先配置或移除该机器。模型按名称或地址指定目标，后端逐次校验目标并顺序执行。手动模式下每条需审批的操作单独确认。对话中的命令卡和审计流水保留当时的机器、地址和账号。
- 在「添加机器」或「机器描述」内逐条添加标签，可按标签搜索。标签会随每次提问发给模型，备注仅保存在本地。请勿将密钥或密码写入标签。
- 已隐藏问题汇总入口，保留相关代码。新对话不再按机器和日期另存归档。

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
- `archive/` 保存旧版的按天归档，新版只写入数据库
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
| `SSH_AI_COMMAND_TIMEOUT_MS` | 单次 SSH 操作超时时间，默认 `300000`（5 分钟） |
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

每轮任务会记录模式、账号、命令、退出码、耗时和审批状态。删除对话时清除消息、对话轮次及关联汇总，保留独立的 `runs` 和 `toolCalls` 审计流水，其中包含命令和输出摘要。

## 开发

```bash
pnpm dev:server   # Fastify on 3060
pnpm dev:web      # Vite on 5173，代理 /api
pnpm test         # 权限策略、旧版归档、机器标签、对话隔离及多机路由与审批测试
```

本地联调不需要真实服务器：

```bash
node scripts/mock-ssh.mjs     # 127.0.0.1:2222  tester/test
node scripts/mock-llm.mjs     # 127.0.0.1:4010/v1
node scripts/smoke-chat.mjs ro "看看负载"
node scripts/smoke-approval.mjs
node scripts/smoke-records.mjs  # 对话、总结、去重、删除
```

## 已知限制

- 私钥暂不支持 passphrase
- 只读命令白名单覆盖常见诊断命令，遇到缺失可以补 `server/src/ssh/policy.ts`
- 读写模式下修改 `/etc` 等 root 文件需要 `sudo tee`，会走审批
- 交互式命令（vim、top 交互模式、`crontab -e`、`tail -f`）会被拒绝
- 尚未做安装包（electron-builder），目前用 `启动 SSH AI运维平台.vbs`、`launch.cmd` 或 `pnpm app` 启动
