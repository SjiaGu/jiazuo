# 嘉 · 手作（jia-bead-studio）

串珠作品展示 + 仓库管理 + 利润核算的网页应用。

- 访客：只能看到**作品展示**（不含任何成本/利润数据）。
- 管理员：登录后可见**材料库、成本计算器、数据概览、利润报表**，并能增删改作品/材料、记录售出、上传配图。

## 技术架构

| 层 | 技术 |
|---|---|
| 前端 | 原生 HTML/CSS/JS，放在 `public/`（`public/index.html` 即首页） |
| 后端 | Cloudflare Worker（`src/index.js`，零依赖，仅用 Web Crypto + D1） |
| 数据库 | Cloudflare D1（SQLite，迁移在 `migrations/`） |
| 图片 | 又拍云（UPYUN）表单直传；未配置时自动降级为本地 dataURL |

> ❓ **为什么没有根目录的 `index.html`？**
> 因为 Cloudflare 的静态资源统一放在 `public/` 目录。部署时由 `wrangler.toml` 里的
> `[assets] directory = "./public"` 指定，Worker 会自动把 `public/index.html`
> 作为网站首页对外提供，无需把它放到项目根目录。

## 目录结构

```
.
├── public/
│   └── index.html          # 前端页面（唯一入口）
├── src/
│   └── index.js            # Cloudflare Worker：所有 /api 接口 + D1 读写
├── migrations/
│   └── 0001_init.sql       # D1 建表 + 种子数据（管理员账号、示例材料）
├── wrangler.toml           # Cloudflare 配置（Worker 名、D1 绑定、静态资源目录）
├── package.json
├── README.md               # 本文档（部署 / 架构）
└── manual.md               # 使用手册（管理员日常操作）
```

## 本地预览

```bash
# 1. 安装 wrangler（如未安装）
npm install -g wrangler

# 2. 初始化本地 D1 并应用迁移（首次需要）
wrangler d1 migrations apply jia_studio --local

# 3. 启动本地服务
wrangler dev --local --port 8787
# 浏览器打开 http://localhost:8787
```

## 部署到 Cloudflare（公网）

> ⚠️ **本项目是一个 Cloudflare Worker**（`main = "src/index.js"` + D1 + 静态资源），
> **不是纯静态站点**。请勿用 Cloudflare **Pages** 的 Git 导入——那只会托管 `public/`，
> 而 `src/index.js` 里的全部 `/api` 接口都不会被部署，D1 也绑不上，网站将只剩一个打不开功能的首页。
> 请用下面的 **Worker 部署** 方式。

### 前置：先在 Cloudflare 创建真实 D1 库
`wrangler.toml` 中的 `database_id` 目前是占位符，必须换成你自己的真实库 id：
```bash
wrangler d1 create jia_studio
# 把命令返回的 id 填进 wrangler.toml 的 database_id，并 git commit 推到 GitHub
```

### 方式 A：连 GitHub 自动部署（推荐，Workers Builds）
1. 把项目推到 GitHub 仓库（`.dev.vars` / `.env` 已被 `.gitignore` 排除，不会泄露密码）。
2. Cloudflare 控制台 → **Workers & Pages** → **Create** → **Worker** → 选择 **"Connect to Git"**，连接你的 GitHub 仓库。
3. 在 Worker 的 **Settings → Variables and Secrets** 里添加又拍云 5 个变量（见文末表格；密码类用 *Secret* 类型）。
4. 首次部署后，在本地终端对远程库应用数据库迁移（建表 + 种子数据）：
   ```bash
   wrangler d1 migrations apply jia_studio --remote
   ```
5. 之后每次 `git push` 到 main，Cloudflare 会自动重新部署。

### 方式 B：GitHub Actions 自动部署（更可控，仓库已附带）
仓库根已包含 `.github/workflows/deploy.yml`：push 到 main 时自动 `wrangler deploy` 并应用 D1 迁移。
只需在 GitHub 仓库 **Settings → Secrets and variables → Actions → Secrets** 添加：
- `CLOUDFLARE_API_TOKEN`：CF 后台 *My Profile → API Tokens* 创建，权限给 `Account | Cloudflare Workers Scripts` 与 `Account | D1` 的编辑权限。
- `CLOUDFLARE_ACCOUNT_ID`：CF 控制台右侧账号 ID。
又拍云的 5 个变量仍需在 CF 控制台 Worker 的 Variables 里设置（见文末表格）。

### 方式 C：纯命令行部署
```bash
# 1. 应用迁移到远程数据库（建表 + 种子数据）
wrangler d1 migrations apply jia_studio --remote

# 2. 部署 Worker + 静态资源
wrangler deploy
```

### 必填配置（Cloudflare 后台 → 对应 Worker/Pages → Variables）
| 变量名 | 说明 |
|---|---|
| `UPYUN_OPERATOR` | 又拍云操作员名 |
| `UPYUN_PASSWORD` | 又拍云操作员密码 |
| `UPYUN_BUCKET` | 又拍云空间名 |
| `UPYUN_DOMAIN` | 图片**对外访问前缀**。`/img` 表示走本 Worker 的 HTTPS 图片代理（**无需备案域名**，浏览器请求 `https://你的worker.workers.dev/img/...` 由 Worker 去又拍云取图转发）；若有自己备案域名则填 `https://img.你的域名.com` |
| `UPYUN_SOURCE_URL` | 又拍云图片**真实源站**（Worker 服务端 fetch 用，不经过浏览器）。无备案域名时填 `http://jiazuo-upyun.test.upcdn.net`；有备案域名时填同 `UPYUN_DOMAIN` 的 HTTPS 地址 |
| `UPYUN_FORM_SECRET` | 又拍云「文件密钥 / 表单API密钥」（控制台 **功能配置 → 存储管理** 里设置；不填则上传降级为本地 dataURL） |

> **图片显示无需备案域名**：本项目内置 `/img/*` 代理。把 `UPYUN_DOMAIN` 设为 `/img`、`UPYUN_SOURCE_URL` 设为又拍云 HTTP 源站（如 `http://jiazuo-upyun.test.upcdn.net`），图片即经你自己的 HTTPS Worker 中转显示，又拍云照常存图、管图。
> 未配置又拍云（或缺少 `UPYUN_FORM_SECRET`）时，图片会用本地 dataURL 暂时存储（功能可用，但图片不跨设备同步）。
> 注意：表单上传要求先在控制台开启「文件密钥」，否则上传会报 `form api disabled`。
> 又拍云 `test.upcdn.net` 为测试域名（仅供测试，可能限速/回收），长期生产建议自备备案域名并改用 `https://img.你的域名.com`。

## 默认管理员账号（见 `migrations/0001_init.sql`）

| 用户名 | 密码 |
|---|---|
| `sjia` | `666888` |
| `drbin` | `pai530` |

> 上线后请尽快修改密码：编辑 `migrations/0001_init.sql` 中对应的 `password_hash`
> （用 `sha256(密码 + 'jia_studio_salt_v2')` 重新生成），重新执行迁移。

## 常用命令

```bash
npm run dev       # 等同 wrangler dev
npm run deploy    # 等同 wrangler deploy
```

详见 **manual.md**（操作手册）。
