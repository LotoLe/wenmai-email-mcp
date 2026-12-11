# 稳卖个人邮箱插件 / MCP（`wenmai-email`）

面向 **稳卖Agent**（Codex 标准插件 + 内嵌 MCP App 管理台）、**稳卖浏览器** 及通用 MCP 客户端的个人邮箱插件，支持同时连接与批量管理多个 **网易个人邮箱（163 / 126 / yeah.net）** 与 **个人 Gmail**（预留 Outlook OAuth 2.0 门控扩展）。

## 核心特性

- **原生 Codex 标准插件（`.codex-plugin/plugin.json`）+ 内嵌 MCP App 管理台**：
  - 仓库本身既是标准 Codex 插件包，也是可直接订阅的 GitHub 插件市场（`.agents/plugins/marketplace.json`）；
  - 内置 `ui://wenmai-email/console.html` MCP App 资源与 `open_email_console` 全局入口，在稳卖客户端内无需跳转外部浏览器即可直接打开全尺寸管理台（支持亮暗主题自动跟随、Excel `.xlsx` 批量导入、分页管理与系统代理自动识别）；
  - 客户端安装插件后自动将 `.mcp.json` 中的 `node` 重定向到客户端内置 Electron Node，并按当前登录账号将加密库隔离存储在 `<CODEX_HOME>/plugin-data/wenmai-email/`（免卸载覆盖更新不丢邮箱配置）。
- **即贴即装（零编译、零子包下载）**：仓库已预打包单文件可执行程序 `bin/wenmai-email-mcp.cjs`（无任何 C++ `.node` 原生模块、零运行时第三方 npm 依赖），兼容独立 MCP 客户端与本地回环浏览器向导（`--setup`）。
- **两层防误发安全护栏**：默认开启 **「仅读取与创建草稿」** 模式；开启 **「允许直接发信」** 后，非完全访问权限会话下发信/回复前自动通过 `elicitInput` 弹出客户端原生确认卡（展示真实发件账号、收件人、主题与正文预览）。
- **针对国内邮箱与网络环境深度适配**：
  - **网易 163 / 126 / yeah.net**：内置 `RFC 2971 (IMAP ID)` 自动身份握手（彻底解决常见开源插件的 `Unsafe Login` 报错）及 `GB18030 / GBK` 中文编码解析。
  - **个人 Gmail**：支持 `HTTP CONNECT` 与 `SOCKS5` 代理隧道直穿 `993 / 465` 端口，采用 16 位 Google 应用专用密码长期稳定在线（无测试版 OAuth 7 天强制掉线问题）。
  - **个人 Outlook / Hotmail**：适配微软全面停用密码直连后的官方 **OAuth 2.0 PKCE + Microsoft Graph API**，支持自动静默刷新 Token。
- **默认防误发安全护栏**：默认开启 **「仅读取与创建草稿」** 模式（AI 可读信、下附件、把拟好的回复存入草稿箱交由人工核对发送），防止外部恶意邮件提示词注入外发数据；需要时可随时切换为 **「允许直接发信与回复」**。

---

## 一、快速安装（直接复制粘贴 MCP JSON）

### 方式 1：稳卖客户端免环境直装（零外部 Node / Python 依赖，强烈推荐）

直接调用稳卖桌面客户端内置的 `bundled-bun` 运行时（解决桌面双击启动客户端时找不到系统 `npx` 报 `spawn npx ENOENT` 的问题，**客户电脑无需额外安装 Node.js、Python、uvx 或 Git**）：

**macOS 客户端：**

```json
{
  "mcpServers": {
    "wenmai-email": {
      "command": "/bin/sh",
      "args": [
        "-c",
        "for b in \"/Applications/Wenmai Agent.app/Contents/Resources/bundled-bun/darwin-arm64/bun\" \"/Applications/Wenmai Agent.app/Contents/Resources/bundled-bun/darwin-x64/bun\"; do [ -x \"$b\" ] && exec \"$b\" x --bun github:LotoLe/wenmai-email-mcp; done; export PATH=\"/opt/homebrew/bin:/usr/local/bin:$HOME/.bun/bin:$PATH\"; exec npx -y github:LotoLe/wenmai-email-mcp"
      ]
    }
  }
}
```

**Windows 客户端：**

```json
{
  "mcpServers": {
    "wenmai-email": {
      "command": "cmd",
      "args": [
        "/c",
        "if exist \"%LOCALAPPDATA%\\Programs\\Wenmai Agent\\resources\\bundled-bun\\win32-x64\\bun.exe\" (\"%LOCALAPPDATA%\\Programs\\Wenmai Agent\\resources\\bundled-bun\\win32-x64\\bun.exe\" x --bun github:LotoLe/wenmai-email-mcp) else (npx -y github:LotoLe/wenmai-email-mcp)"
      ]
    }
  }
}
```

**其他通用 MCP 客户端（已配好全局 `npx` 环境）：**

```json
{
  "mcpServers": {
    "wenmai-email": {
      "command": "npx",
      "args": [
        "-y",
        "github:LotoLe/wenmai-email-mcp"
      ]
    }
  }
}
```

启用后，直接在对话框对 AI 发送：

> **“帮我打开邮箱配置向导”**

浏览器会自动打开本机安全配置页（若未自动弹出，点击 AI 回复中的 `http://127.0.0.1:...` 链接即可），按页面提示填入授权码点 **「验证并连接」** 即可立即使用，**全程无需重启客户端**。

---

### 方式 2：在 JSON `env` 中直接配置（可选高级用法）

如果希望直接在 JSON 中预置邮箱账号（只填需要用的邮箱即可，无需全填）：

```json
{
  "mcpServers": {
    "wenmai-email": {
      "command": "npx",
      "args": [
        "-y",
        "github:LotoLe/wenmai-email-mcp"
      ],
      "env": {
        "EMAIL_163_USER": "yourname@163.com",
        "EMAIL_163_AUTH_CODE": "你的16位网易客户端授权码",
        "EMAIL_GMAIL_USER": "yourname@gmail.com",
        "EMAIL_GMAIL_APP_PASSWORD": "你的16位Google应用专用密码",
        "EMAIL_PROXY_URL": "http://127.0.0.1:7890",
        "OUTLOOK_CLIENT_ID": "可选-微软个人应用ClientID",
        "EMAIL_ALLOW_SEND": "false"
      }
    }
  }
}
```

| 环境变量 | 是否必填 | 说明 |
| :--- | :--- | :--- |
| `EMAIL_163_USER` | 可选 | 个人网易邮箱（支持 `@163.com`、`@126.com`、`@yeah.net`） |
| `EMAIL_163_AUTH_CODE` | 可选 | 网易邮箱 16 位客户端授权码（非网页登录密码） |
| `EMAIL_GMAIL_USER` | 可选 | 个人 `@gmail.com` 邮箱地址 |
| `EMAIL_GMAIL_APP_PASSWORD` | 可选 | Google 账号 16 位应用专用密码 |
| `EMAIL_PROXY_URL` | 国内连 Gmail 必填 | 本地代理地址，如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:7890`（163 邮箱自动本机直连不受影响） |
| `OUTLOOK_CLIENT_ID` | 连 Outlook 必填 | Azure 应用注册中的个人应用 `Application (client) ID` |
| `EMAIL_ALLOW_SEND` | 可选 | 默认 `"false"`（仅允许读信与存草稿）；设为 `"true"` 允许 AI 直接发信与回复 |
| `EMAIL_DOWNLOAD_DIR` | 可选 | 邮件附件下载目录（默认为当前工作目录下的 `email-attachments`） |

---

## 二、三大个人邮箱授权准备速查

### 1. 网易 163 / 126 / yeah.net 个人邮箱
1. 网页登录 [https://mail.163.com](https://mail.163.com) ，点击顶部 **「设置 → POP3/SMTP/IMAP」**。
2. 开启 **「IMAP/SMTP 服务」**，按提示获取 **16 位客户端授权密码**。
3. 在配置向导（或 `EMAIL_163_AUTH_CODE`）中填入该 16 位授权码。

### 2. 个人 Gmail 邮箱
1. 确认个人 Google 账号已开启 **「两步验证（2-Step Verification）」**。
2. 打开 [Google 应用专用密码页](https://myaccount.google.com/apppasswords)，输入名称（如 `wenmai`）点击创建，复制生成的 **16 位密码**。
3. 国内网络环境请确保在向导顶部（或 `EMAIL_PROXY_URL`）填写本机代理端口（如 `http://127.0.0.1:7890`）。

### 3. 个人 Outlook / Hotmail 邮箱
> 微软已于 2024 年 9 月彻底停用个人 Outlook 密码及应用密码直连 IMAP/SMTP，必须使用官方 OAuth 2.0 授权。
1. 打开 [Azure 应用注册](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) → **新注册**。
2. 受支持的账户类型选择 **「仅个人 Microsoft 账户」**（或包含个人账户）；重定向 URI 平台选择 **「移动和桌面应用程序」** 并勾选/填入 `http://localhost`。
3. 注册后复制概述页的 **应用程序(客户端) ID**，在配置向导点击「前往浏览器授权」（或在对话中让 AI 调用 `email_outlook_login`）登录一次即可长期自动续期。

---

## 三、常用对话提问示例

- **引导与检查**：“帮我打开邮箱配置向导” / “看看我现在连了哪几个邮箱，各有多少未读邮件？”
- **总结与筛选**：“读取我 163 邮箱最近 5 封未读邮件，按重要程度总结核心内容”
- **下载附件**：“搜索发件人或主题包含‘报价单’的邮件，把里面的 PDF/Excel 附件下载下来”
- **安全起草回复**：“针对刚才那封客户的咨询邮件，帮我拟一封礼貌专业的回复存入草稿箱”
- **整理归档**：“把收件箱里那两封系统通知邮件标为已读”

---

## 四、内置 MCP 工具、Prompts 与文档资源一览

### 工具（12 个）
| 工具名称 | 功能说明 |
| :--- | :--- |
| `email_usage_guide` | 返回当前连接状态、三大邮箱配置步骤与提问话术指南 |
| `email_open_setup_wizard` | 启动并打开本机 `127.0.0.1` 可视化安全配置向导网页 |
| `email_outlook_login` | 拉起系统浏览器执行个人 Outlook OAuth 2.0 PKCE 登录 |
| `email_list_accounts` | 列出当前已启用邮箱及发信权限级别 |
| `email_list_folders` | 列出收件箱、草稿箱、已发送等全部文件夹及邮件数 |
| `email_search_messages` | 按关键词、发件人、日期、未读状态检索邮件摘要 |
| `email_get_message` | 读取清洗后的单封邮件正文与附件元数据 |
| `email_download_attachment` | 将邮件附件安全下载至本地目录 |
| `email_create_draft` | 将拟好的邮件写入对应邮箱草稿箱（默认安全模式可用） |
| `email_send_message` | 直接发送新邮件（需开启允许直接发信权限） |
| `email_reply_message` | 直接回复指定邮件（需开启允许直接发信权限） |
| `email_update_message` | 标记已读/未读、加星标，或移动至归档/垃圾箱 |

### 快捷提示词（MCP Prompts）与资源（MCP Resources）
- **Prompts**：`email-quickstart`（配置上手向导）、`daily-unread-briefing`（未读邮件高优简报）、`draft-safe-reply`（安全起草回复存草稿）
- **Resource**：`email://guide/quickstart`（内置完整快速上手手册）

---

## 五、常见报错排查

| 现象 / 报错信息 | 原因与解决办法 |
| :--- | :--- |
| `认证失败 / 535 Authentication failed` | 填成了邮箱网页登录密码。请确认填写的是 163「16 位客户端授权码」或 Google「16 位应用专用密码」。 |
| `Unsafe Login`（网易邮箱） | 本项目已内置 `RFC 2971` 握手；若仍出现，请登录 `mail.163.com` 确认「设置 → POP3/SMTP/IMAP」中的 `IMAP/SMTP 服务` 开关处于开启状态。 |
| 连接 `imap.gmail.com:993` 超时 | 国内网络直连不通 Gmail。请在配置向导顶部（或 `EMAIL_PROXY_URL`）填入本机代理如 `http://127.0.0.1:7890`。 |
| 提示处于安全模式拦截发信 | 默认防误发保护生效。可让 AI 改调 `email_create_draft` 存入草稿箱，或打开配置向导切换为「允许直接发送与回复邮件」。 |

---

## 六、开发与构建

```bash
npm install
npm run build
npm test
```
