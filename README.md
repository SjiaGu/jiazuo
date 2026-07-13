# 嘉 · 手作（jia-bead-studio）

串珠作品展示 + 仓库管理 + 成本利润核算的网页应用。

> 每一颗珠子都有它的故事。记录材料、展示作品、珍视每一个缘分。

- 访客：只能看到**作品展示**（不含任何成本/利润数据）。
- 管理员：登录后可见**材料库、成本计算器、数据概览、利润报表**，并能增删改作品/材料、记录售出、上传配图。
- **作品卡片翻转**：任意访客/管理员点击作品卡片即可翻转——
  - 访客翻转看到「作品介绍」（录入时手动填写的文字）；
  - 管理员翻转看到「成本明细 / 利润」（材料用量、成本总计、售价与利润）。
  同一种卡片，两种身份看到的内容不同。
- **顾客订购**：访客点击作品上的「订购」按钮，自动生成订单号（格式：`年月日-作品名-序号`），引导添加微信 `18628339331` 并一键复制订单信息；可填写选填的联系方式。管理员在「订单管理」中按 **订购 → 下单 → 发货** 推进：下单后作品「已售 +1」，发货后利润计入报表；支持按时间查询、删除（自动回滚已售）与导出 CSV（文件名带导出时刻）。
- **作品大类筛选**：作品可归属「水晶 / 藏饰 / 玉石」等大类，访客在画廊上方按大类筛选；卡片标题下显示所属大类标签。
- **批量上传本地图片**：本地按 `大类/作品名/图片` 两级文件夹整理好图片后，运行 `node scripts/bulk-upload.mjs <图片根目录>`（需 `ADMIN_PASS` 环境变量），即可自动上传到 R2 并写入作品（默认售价 888、封面取首图、大类取上层文件夹名）。上传后会导出 `scripts/.covers-manifest.json` 封面清单，由人工（或视觉 API）写好介绍后，用 `node scripts/apply-descriptions.mjs` 写回数据库。

## 技术架构

| 层 | 技术 |
|---|---|
| 前端 | 原生 HTML/CSS/JS，放在 `public/`（`public/index.html` 即首页） |
| 后端 | Cloudflare Worker（`src/index.js`，零依赖，仅用 Web Crypto + D1 + R2） |
| 数据库 | Cloudflare D1（SQLite，迁移在 `migrations/`） |
| 图片 | Cloudflare R2（公开访问）；未配置 R2 时自动降级为本地 dataURL |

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
├── scripts/
│   └── bulk-upload.mjs     # 批量上传本地分类图片（两级文件夹 → R2 + D1）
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
3. 在 Cloudflare 控制台创建 R2 桶（默认已建好 `jiazuo-images` 并开启 **R2.dev 公开访问**），`wrangler.toml` 已用 `[[r2_buckets]]` 绑定好，无需额外配置变量。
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
图片走 R2（绑定见 `wrangler.toml`），无需在控制台额外设置存储变量。

### 方式 C：纯命令行部署
```bash
# 1. 应用迁移到远程数据库（建表 + 种子数据）
wrangler d1 migrations apply jia_studio --remote

# 2. 部署 Worker + 静态资源
wrangler deploy
```

### 图片存储（Cloudflare R2）
图片已迁移至 Cloudflare R2，配置在 `wrangler.toml` 的 `[[r2_buckets]]`（`binding = "IMG"`，`bucket_name = "jiazuo-images"`）。

> 图片经本 Worker 的 `/img/<key>` 路由由服务端从 R2 读取并转发（与网站同域、免备案、无跨域），无需开启 R2.dev 公开访问。上传/列目录/删除均由 Worker 通过 R2 绑定完成；未配置 R2 时自动降级为本地 dataURL（功能可用，但图片不跨设备同步）。

## 默认管理员账号

> 系统预置的管理员账号在 `migrations/0001_init.sql` 中（含 `sjia`、`drbin` 两个用户）。
> 出于安全考虑此处不列出明文密码，**上线后请尽快修改密码**：编辑 `migrations/0001_init.sql`
> 中对应的 `password_hash`（用 `sha256(密码 + 'jia_studio_salt_v2')` 重新生成），重新执行迁移。

## 常用命令

```bash
npm run dev       # 等同 wrangler dev
npm run deploy    # 等同 wrangler deploy
```

详见 **manual.md**（操作手册）。
