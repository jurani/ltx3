# Jasna-LTX 资源库（含每 5 小时自动更新）

本工程是基于 [`qun950303/jasna-ltx`](https://github.com/qun950303/jasna-ltx) 的静态资源库：
纯前端页面 + `data/movies.json` 数据文件。本版本补齐了原先 README 声称存在、但仓库里实际缺失的
**自动更新功能**：GitHub Actions 每天 5 次（约每 5 小时）运行同步引擎，把源头最新资源合并进 `data/movies.json`
并自动提交；如果已把仓库连接到 Cloudflare Pages，提交后会自动重新部署上线。

---

## 自动更新是怎么工作的

```
.github/workflows/sync.yml   （每天 5 次定时触发，也可手动运行）
        │
        ▼
scripts/sync.js              （抓取源头公开页面 → 合并 → 原子写入 data/movies.json）
        │  有变化才提交
        ▼
git commit & push  ──►  Cloudflare Pages / 其它 Git 集成平台自动部署
```

同步引擎每次做这些事：

1. 读取源头首页 `https://ltxlib.dpdns.org/` 内嵌的 `__LTX_INIT__` 公开快照，合并最新作品的全部元数据
   （标题、中文标题、演员、片商、导演、日期、封面、长截图、评分、票数、分类、字幕、体积、状态等）。
2. 读取源头 `sitemap.xml`，找出本地缺失的旧作品，串行读取公开详情页 `/movie/<番号>` 补齐（请求间隔 800ms，
   遇到限流会自动放慢并重试）；**每次最多补 120 个**（可用 `--max-new` 调整），剩下的会在之后每次运行时继续补，直到补齐。
3. 增量合并 `genres`、`avatars` 字典，并重算 `actors`、`actorTotals`、`genreTotals` 统计。
4. **本地已有的下载链接（`links` / `pending_links` / `resources`）永远不会被空数据覆盖**；
   只有本地完全没有链接的条目，才会使用源头公开数据里出现的链接。
5. 数据没有变化时不写文件、不产生提交，避免无意义的部署。
6. 首页抓取失败或页面结构变化时直接报错退出，不修改任何文件，避免把坏数据写进仓库。

> **关于下载链接的重要说明**
>
> 源头站点已从 `ltx.libray.workers.dev` 迁移到 `https://ltxlib.dpdns.org/`。旧站接口已全部停用
> （`/api/items` 返回 HTTP 410）。新站把下载链接放在需要人机验证（Cloudflare Turnstile）的接口后面，
> 公开页面里 `link` 字段始终为空；同时新站 `robots.txt` 明确禁止自动程序访问 `/api/`。
> 因此本同步引擎**只读取公开页面**（首页、`sitemap.xml`、`/movie/<番号>`），不访问受保护接口、
> 不绕过任何人机验证。
>
> 结果是：**目录元数据会自动保持最新**（新作上架、评分/分类/演员变化都会同步）；
> 但**新入库作品暂时不会带下载链接**（页面上不显示复制/下载按钮），旧数据里已有的链接全部保留。
> 如果你有合法的链接来源，可以在 `scripts/sync.js` 的合并逻辑里接入。

---

## 目录结构

```
jasna-ltx/
├── index.html                       # 前端单页应用（运行时读取 data/movies.json）
├── css/style.css                    # 样式
├── js/app.js                        # 旧版前端脚本（index.html 已内嵌新前端，此文件仅保留兼容）
├── data/movies.json                 # 核心数据库（自动更新目标文件）
├── scripts/
│   ├── sync.js                      # 自动同步引擎（零依赖，Node.js 18+）
│   └── sync.test.js                 # 同步引擎单元测试（node:test）
├── .github/workflows/sync.yml       # GitHub Actions 定时任务（每 5 小时）
├── robots.txt
└── README.md
```

---

## 上线与启用自动更新

### 第一步：把改动推送到你的 GitHub 仓库

在项目目录执行（把地址换成你自己的仓库）：

```bash
git add .
git commit -m "feat: 添加每 5 小时自动更新（sync.js + Actions 工作流）"
git push
```

### 第二步：确认 GitHub Actions 有写入权限

1. 打开仓库的 **Settings → Actions → General → Workflow permissions**。
2. 选择 **Read and write permissions** 并保存（工作流里也已经声明 `permissions: contents: write`）。
3. 打开仓库的 **Actions** 页面，左侧选择「自动同步资源库」，点击 **Run workflow** 手动跑一次验证。
4. 运行结束后，仓库里应出现一个 `chore(sync): 自动更新资源库…` 提交（数据无变化时不会有提交）。

> GitHub 的定时任务只在仓库**默认分支**上生效；新仓库默认分支通常是 `main`。
> 另外，仓库连续 60 天没有任何提交时，GitHub 会自动停用定时工作流，有新的 push 后会恢复。

### 第三步：连接 Cloudflare Pages（已连接可跳过）

1. 登录 [Cloudflare 控制台](https://dash.cloudflare.com/) → **Workers 和 Pages** → **创建** → **Pages** → **连接到 Git**。
2. 选择你的仓库；框架预设选 `None`，构建命令留空，构建输出目录填 `.`。
3. 保存并部署。之后每次工作流把新的 `data/movies.json` 推送到仓库，Cloudflare Pages 会自动重新部署。

### 定时说明

- 工作流 cron 为 `0 */5 * * *`（UTC）：每天在 **00:00、05:00、10:00、15:00、20:00 UTC** 运行，
  对应北京时间 **08:00、13:00、18:00、23:00、次日 04:00**。
  相邻两次间隔 5 小时（跨零点那次 20:00→次日 00:00 为 4 小时）。
- GitHub Actions 的定时任务在高峰期可能延迟几分钟到几十分钟触发，这是 GitHub 平台行为，属正常现象。
- 自动同步不需要任何仓库 Secrets 或第三方密钥，使用的是 GitHub 自带的 `GITHUB_TOKEN`。

---

## 本地使用

需要 Node.js 18 及以上（无需 `npm install`，零依赖）：

```bash
# 只检查、不写文件（推荐先用它看结果）
node scripts/sync.js --dry-run

# 常规同步：首页最新 + 最多补抓 120 个缺失详情页
node scripts/sync.js

# 只同步首页最新一页，不补旧条目
node scripts/sync.js --max-new=0 --no-sitemap

# 一次性补齐 sitemap 中所有缺失条目（约数千个页面，耗时较久，建议手动执行）
node scripts/sync.js --backfill-all

# 运行单元测试
node scripts/sync.test.js
```

其它选项：`--source=<url>`（默认 `https://ltxlib.dpdns.org`，也可用环境变量 `LTX_SOURCE`）、
`--data=<file>`、`--no-backfill`、`--help`。

Windows 下如果不想依赖 GitHub Actions，也可以用「任务计划程序」每 5 小时执行
`node scripts/sync.js` 并自行推送/部署；但云端 Actions 方案不需要本机开机，推荐使用。

---

## 常见问题

- **Actions 里提示 `Permission ... denied` / push 失败**：按第二步开启 Workflow permissions 的写权限。
- **工作流运行成功但没有新提交**：说明本次检查数据没有变化（`sync.js` 会输出「数据没有变化，不写入文件」）。
- **工作流失败并提示 `首页中没有找到 __LTX_INIT__ 快照`**：源头站点改版或临时限制访问，本次不会破坏本地数据；
  等下次重试，或到 `scripts/sync.js` 更新解析逻辑。
- **新作品没有下载按钮**：原因见上方「关于下载链接的重要说明」，属于源头站点限制，不是同步失败。
- **想调整频率**：修改 `.github/workflows/sync.yml` 里的 `cron`（例如每 3 小时：`0 */3 * * *`）。
