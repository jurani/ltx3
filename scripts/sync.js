#!/usr/bin/env node
'use strict';

/**
 * Jasna-LTX 自动同步引擎
 * ---------------------------------------------------------------------------
 * 只读取源头站点对公开访问者开放的页面（首页 SSR 快照、sitemap.xml、作品详情页），
 * 不访问 /api/ 下的受保护接口（源站 robots.txt 明确 Disallow: /api/），
 * 不绕过任何人机验证，也不伪造浏览器指纹。
 *
 * 同步内容：
 *   1. 首页首屏公开的条目（含标题、演员、封面、评分、分类等元数据）→ 合并入库；
 *   2. sitemap.xml 中本地缺失的旧条目 → 逐页读取公开详情页补齐（每次有数量上限，分批补齐）；
 *   3. 自动合并 genres / avatars 字典并重算演员、分类统计；
 *   4. 本地已有的下载链接（links / pending_links / resources）永远不被空数据覆盖。
 *
 * 注意：源站现在把下载链接放在需要人机验证的接口后面，公开页面里不会出现链接，
 *       所以新入库条目的下载链接要等有合法的链接来源后才会出现；这不影响目录元数据的自动更新。
 *
 * 用法：
 *   node scripts/sync.js                     # 常规增量同步（首页 + 最多 120 个缺失详情页）
 *   node scripts/sync.js --dry-run           # 只检查并打印结果，不写入文件
 *   node scripts/sync.js --max-new=0         # 只同步首页，不补旧条目
 *   node scripts/sync.js --backfill-all      # 一次性补齐 sitemap 中所有缺失条目（请求较多）
 *   node scripts/sync.js --no-sitemap        # 完全跳过 sitemap 与详情页
 *   node scripts/sync.js --source=https://ltxlib.dpdns.org --data=data/movies.json
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_SOURCE = 'https://ltxlib.dpdns.org';
const DEFAULT_MAX_NEW = 120;
const USER_AGENT = 'Jasna-LTX-Sync/1.0 (public catalog metadata sync; respects robots.txt)';
const UNKNOWN_ACTOR = '（未知女优）';
const DETAIL_DELAY_MS = 800;
const DETAIL_MAX_DELAY_MS = 8000;
const REQUEST_TIMEOUT_MS = 30000;
const REQUEST_RETRIES = 3;

const TEXT_FIELDS = ['title', 'title_zh', 'date', 'maker', 'cover', 'url', 'shot', 'director', 'subtitle'];
const NUMBER_FIELDS = ['score', 'votes', 'added_at', 'size', 'rawScore', 'comments', 'people', 'likers', 'lists'];
const BOOL_FIELDS = ['pending', 'missing', 'waiting'];
const ARRAY_FIELDS = ['actors', 'genres'];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printHelp() {
  console.log(
    [
      'Jasna-LTX 自动同步引擎',
      '',
      '用法: node scripts/sync.js [选项]',
      '',
      '选项:',
      `  --source=<url>      源头站点地址（默认 ${DEFAULT_SOURCE}，也可用环境变量 LTX_SOURCE）`,
      '  --data=<file>       本地数据文件（默认 data/movies.json）',
      `  --max-new=<n>       单次最多补抓多少个缺失详情页（默认 ${DEFAULT_MAX_NEW}；0 表示不补）`,
      '  --backfill-all      忽略上限，一次性补齐 sitemap 中所有缺失条目',
      '  --no-backfill       不补抓缺失详情页（仍读取 sitemap 统计缺失数量）',
      '  --no-sitemap        完全跳过 sitemap 与详情页，只同步首页',
      '  --dry-run           只检查并打印结果，不写入文件',
      '  -h, --help          显示本帮助',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const opts = {
    source: process.env.LTX_SOURCE || DEFAULT_SOURCE,
    dataFile: path.join(ROOT, 'data', 'movies.json'),
    maxNew: DEFAULT_MAX_NEW,
    backfill: true,
    backfillAll: false,
    sitemap: true,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const takeValue = (name) => {
      if (arg.startsWith(name + '=')) return arg.slice(name.length + 1);
      if (i + 1 < argv.length) return argv[++i];
      throw new Error(`参数 ${name} 缺少值`);
    };

    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-sitemap') {
      opts.sitemap = false;
      opts.backfill = false;
    } else if (arg === '--backfill-all') {
      opts.backfill = true;
      opts.backfillAll = true;
      opts.sitemap = true;
    } else if (arg === '--no-backfill') opts.backfill = false;
    else if (arg === '--source' || arg.startsWith('--source=')) opts.source = takeValue('--source');
    else if (arg === '--data' || arg.startsWith('--data=')) opts.dataFile = path.resolve(takeValue('--data'));
    else if (arg === '--max-new' || arg.startsWith('--max-new=')) {
      const value = Number(takeValue('--max-new'));
      if (!Number.isInteger(value) || value < 0) throw new Error('--max-new 需要一个非负整数');
      opts.maxNew = value;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }

  opts.source = String(opts.source).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(opts.source);
  } catch {
    throw new Error(`无效的源头地址: ${opts.source}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('--source 只支持 http(s) 地址');
  }
  return opts;
}

async function fetchText(url, options = {}) {
  const {
    retries = REQUEST_RETRIES,
    timeoutMs = REQUEST_TIMEOUT_MS,
    accept = 'text/html,application/xhtml+xml',
    label = url,
    onRetry = null,
  } = options;

  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: {
          'user-agent': USER_AGENT,
          accept,
          'accept-language': 'zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7',
          'cache-control': 'no-cache',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (resp.ok) return await resp.text();

      const retryable = resp.status === 429 || resp.status >= 500;
      const err = new Error(`HTTP ${resp.status}`);
      err.status = resp.status;
      err.retryable = retryable;
      const retryAfter = Number(resp.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) {
        err.retryAfterMs = Math.min(retryAfter * 1000, 30000);
      }
      try {
        if (resp.body) await resp.body.cancel();
      } catch {
        /* 忽略响应体取消失败 */
      }
      throw err;
    } catch (err) {
      lastError = err;
      const retryable = err.retryable !== undefined ? err.retryable : true;
      if (attempt >= retries || !retryable) break;
      if (onRetry) onRetry(err, attempt);
      const backoff = err.status === 429
        ? Math.min(3000 * attempt, 15000)
        : Math.min(1000 * 2 ** (attempt - 1), 8000);
      const delay = (err.retryAfterMs || backoff) + Math.floor(Math.random() * 300);
      console.warn(`[sync] ${label} 请求失败（${err.message}），${delay}ms 后重试（${attempt}/${retries}）`);
      await sleep(delay);
    }
  }
  throw lastError;
}

function extractSsrInit(html) {
  if (typeof html !== 'string') return null;
  const match = html.match(/<script[^>]*\bid=["']__LTX_INIT__["'][^>]*>([\s\S]*?)<\/script>/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function extractSitemapMovieCodes(xml) {
  if (typeof xml !== 'string') return [];
  const codes = [];
  const seen = new Set();
  const locRe = /<loc>\s*([^<]+?)\s*<\/loc>/g;
  let match;
  while ((match = locRe.exec(xml)) !== null) {
    let pathname;
    try {
      pathname = new URL(match[1]).pathname;
    } catch {
      continue;
    }
    if (!pathname.startsWith('/movie/')) continue;
    let code;
    try {
      code = decodeURIComponent(pathname.slice('/movie/'.length)).trim();
    } catch {
      continue;
    }
    if (!code || seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return codes;
}

function sameArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function updateItem(item, src) {
  let changed = false;
  const set = (key, value) => {
    if (item[key] !== value) {
      item[key] = value;
      changed = true;
    }
  };

  for (const field of TEXT_FIELDS) {
    const value = src[field];
    if (typeof value === 'string' && value.trim() !== '') set(field, value);
  }
  for (const field of NUMBER_FIELDS) {
    const value = src[field];
    if (typeof value === 'number' && Number.isFinite(value) && (field !== 'size' || value > 0)) set(field, value);
  }
  for (const field of BOOL_FIELDS) {
    const value = src[field];
    if (typeof value === 'boolean') set(field, value);
  }
  for (const field of ARRAY_FIELDS) {
    const value = src[field];
    if (Array.isArray(value) && value.length > 0 && !sameArray(item[field], value)) set(field, value.slice());
  }

  // 本地已有链接时永远保留本地链接；只有本地完全没有链接时才用公开数据补全
  const localLinks = Array.isArray(item.links) ? item.links : [];
  if (localLinks.length === 0) {
    const srcLinks = Array.isArray(src.links) && src.links.length
      ? src.links.slice()
      : (typeof src.link === 'string' && src.link ? [src.link] : []);
    if (srcLinks.length) {
      set('links', srcLinks);
      set('link', typeof src.link === 'string' && src.link ? src.link : srcLinks[0]);
      if (src.linkType !== undefined && src.linkType !== null) set('linkType', src.linkType);
      set('linkPending', Boolean(src.linkPending));
    }
  }

  const localPending = Array.isArray(item.pending_links) ? item.pending_links : [];
  if (localPending.length === 0 && Array.isArray(src.pending_links) && src.pending_links.length) {
    if (!sameArray(item.pending_links, src.pending_links)) set('pending_links', src.pending_links.slice());
  }

  return changed;
}

function createItem(src) {
  const num = (value, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
  const str = (value) => (typeof value === 'string' ? value : '');
  const link = str(src.link);
  const links = Array.isArray(src.links) ? src.links.slice() : (link ? [link] : []);

  return {
    actors: Array.isArray(src.actors) ? src.actors.slice() : [],
    added_at: num(src.added_at, Date.now()),
    code: String(src.code),
    comments: num(src.comments),
    cover: str(src.cover),
    date: str(src.date),
    director: str(src.director),
    genres: Array.isArray(src.genres) ? src.genres.slice() : [],
    likers: num(src.likers),
    link,
    linkPending: Boolean(src.linkPending),
    linkType: src.linkType === undefined ? null : src.linkType,
    links,
    lists: num(src.lists),
    maker: str(src.maker),
    missing: Boolean(src.missing),
    pending: Boolean(src.pending),
    pending_links: Array.isArray(src.pending_links) ? src.pending_links.slice() : [],
    people: num(src.people),
    rawScore: num(src.rawScore, num(src.score)),
    resources: Array.isArray(src.resources) ? src.resources.slice() : [],
    score: num(src.score),
    shot: str(src.shot),
    size: num(src.size),
    subtitle: str(src.subtitle),
    title: str(src.title),
    title_zh: str(src.title_zh) || str(src.title),
    url: str(src.url),
    votes: num(src.votes),
    waiting: Boolean(src.waiting),
  };
}

function mergeMetaMap(target, src) {
  let added = 0;
  if (!src || typeof src !== 'object') return 0;
  for (const [key, value] of Object.entries(src)) {
    if (value === undefined || value === null) continue;
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      target[key] = value;
      added++;
    }
  }
  return added;
}

function recomputeAggregates(data) {
  const actorCounts = new Map();
  const genreCounts = new Map();

  for (const item of data.items) {
    const actors = Array.isArray(item.actors) && item.actors.length ? item.actors : [UNKNOWN_ACTOR];
    for (const actor of actors) actorCounts.set(actor, (actorCounts.get(actor) || 0) + 1);
    if (Array.isArray(item.genres)) {
      for (const genre of item.genres) genreCounts.set(genre, (genreCounts.get(genre) || 0) + 1);
    }
  }

  // 排序只使用计数与字符串码点，跨 Node 版本/语言环境完全确定，避免无意义的文件变动
  const sortCounts = (entries) =>
    entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  data.actors = sortCounts([...actorCounts.entries()]);
  data.actorTotals = data.actors.map(([name, count]) => [name, count]);
  data.genreTotals = sortCounts([...genreCounts.entries()]);
}

function mergeCatalog(data, source) {
  if (!Array.isArray(data.items)) data.items = [];
  if (!data.genres || typeof data.genres !== 'object') data.genres = {};
  if (!data.avatars || typeof data.avatars !== 'object') data.avatars = {};

  const byCode = new Map(data.items.map((item) => [item.code, item]));
  const added = [];
  const updated = [];
  const inputs = [...(source.homeItems || []), ...(source.fetchedItems || [])];

  for (const src of inputs) {
    if (!src || typeof src !== 'object') continue;
    const code = String(src.code || '').trim();
    if (!code) continue;

    const existing = byCode.get(code);
    if (existing) {
      if (updateItem(existing, src) && !updated.includes(code)) updated.push(code);
    } else {
      const item = createItem({ ...src, code });
      data.items.push(item);
      byCode.set(code, item);
      added.push(code);
    }
  }

  let genresAdded = 0;
  let avatarsAdded = 0;
  for (const genres of source.genreMaps || [source.genres]) genresAdded += mergeMetaMap(data.genres, genres);
  for (const avatars of source.avatarMaps || [source.avatars]) avatarsAdded += mergeMetaMap(data.avatars, avatars);

  if (source.nyaa && !data.nyaa) data.nyaa = source.nyaa;

  recomputeAggregates(data);

  return { added, updated, metadata: { genres: genresAdded, avatars: avatarsAdded } };
}

function formatTime(value) {
  if (value === null || value === undefined || value === '') return '未知';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* 忽略清理失败 */
    }
    throw err;
  }
}

function emptyData() {
  return {
    avatars: {},
    buzz: {},
    genres: {},
    items: [],
    nyaa: null,
    updated_at: null,
    actorTotals: [],
    actors: [],
    genreTotals: [],
  };
}

async function runSync(opts) {
  const log = (...args) => console.log('[sync]', ...args);
  const warnings = [];

  // ---------- 1. 读取本地数据 ----------
  let data;
  if (fs.existsSync(opts.dataFile)) {
    data = JSON.parse(fs.readFileSync(opts.dataFile, 'utf8'));
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) {
      throw new Error(`本地数据格式不正确（缺少 items 数组）: ${opts.dataFile}`);
    }
  } else {
    data = emptyData();
    log(`本地数据不存在，将新建: ${opts.dataFile}`);
  }
  if (!data.genres || typeof data.genres !== 'object') data.genres = {};
  if (!data.avatars || typeof data.avatars !== 'object') data.avatars = {};
  if (!data.buzz || typeof data.buzz !== 'object') data.buzz = {};
  if (data.nyaa === undefined) data.nyaa = null;

  const before = JSON.stringify(data);
  const localCodes = new Set(data.items.map((item) => item.code));
  log(`数据源: ${opts.source}`);
  log(`本地现有 ${data.items.length} 部，上次更新于 ${formatTime(data.updated_at)}`);

  // ---------- 2. 首页公开数据（总是先抓，失败则整体中止且不写文件） ----------
  const homeHtml = await fetchText(`${opts.source}/`, { label: '首页' });
  const homeInit = extractSsrInit(homeHtml);
  const homePage = homeInit && homeInit.firstPage;
  if (!homePage || !Array.isArray(homePage.items)) {
    throw new Error('首页中没有找到 __LTX_INIT__ 快照（源站可能已改版或被临时限制访问），本次不修改任何文件');
  }
  log(
    `首页公开 ${homePage.items.length} 部（源站目录总计 ${homePage.catalogTotal ?? homePage.total ?? '未知'} 部，` +
      `源站数据更新于 ${formatTime(homePage.updated_at)}）`,
  );

  // ---------- 3. sitemap + 公开详情页补齐 ----------
  const detailItems = [];
  const detailFailures = [];
  const detailGenreMaps = [];
  const detailAvatarMaps = [];
  let sitemapTotal = 0;
  let pendingBackfill = 0;
  let backfillAttempted = 0;

  if (opts.sitemap) {
    try {
      const sitemapXml = await fetchText(`${opts.source}/sitemap.xml`, {
        accept: 'application/xml,text/xml,*/*',
        label: 'sitemap.xml',
      });
      const codes = extractSitemapMovieCodes(sitemapXml);
      sitemapTotal = codes.length;

      const known = new Set(localCodes);
      for (const item of homePage.items) if (item && item.code) known.add(String(item.code));
      const missing = codes.filter((code) => !known.has(code));
      pendingBackfill = missing.length;

      if (missing.length === 0) {
        log(`sitemap 列出 ${sitemapTotal} 个条目，本地没有缺失`);
      } else if (!opts.backfill) {
        log(`sitemap 列出 ${sitemapTotal} 个条目，本地缺失 ${missing.length} 个（已禁用补抓，留待后续运行）`);
      } else {
        const limit = opts.backfillAll ? missing.length : Math.min(opts.maxNew, missing.length);
        const targets = missing.slice(0, limit);
        backfillAttempted = targets.length;
        log(
          `sitemap 列出 ${sitemapTotal} 个条目，本地缺失 ${missing.length} 个，本次补抓 ${targets.length} 个公开详情页` +
            (limit < missing.length ? `（剩余 ${missing.length - limit} 个留待后续运行）` : ''),
        );

        // 源头对高频请求会返回 429：详情页严格串行、请求之间留出间隔；
        // 一旦被限流就自动加倍间隔并保持放慢，后续运行再继续补。
        let detailDelay = DETAIL_DELAY_MS;
        for (let index = 0; index < targets.length; index++) {
          const code = targets[index];
          if (index > 0) await sleep(detailDelay);

          try {
            const html = await fetchText(`${opts.source}/movie/${encodeURIComponent(code)}`, {
              label: `详情页 ${code}`,
              retries: 4,
              onRetry: (err) => {
                if (err && err.status === 429) detailDelay = Math.min(detailDelay * 2, DETAIL_MAX_DELAY_MS);
              },
            });
            const init = extractSsrInit(html);
            const page = init && init.firstPage;
            const items = page && Array.isArray(page.items) ? page.items : [];
            const hit = items.find(
              (item) => String((item && item.code) || '').toLowerCase() === code.toLowerCase(),
            );
            if (hit) {
              detailItems.push(hit);
              if (page.genres) detailGenreMaps.push(page.genres);
              if (page.avatars) detailAvatarMaps.push(page.avatars);
            } else {
              detailFailures.push({ code, error: '页面中没有匹配的作品数据' });
            }
          } catch (err) {
            detailFailures.push({ code, error: err.message });
          }

          if ((index + 1) % 20 === 0 || index + 1 === targets.length) {
            log(
              `详情页进度 ${index + 1}/${targets.length}（成功 ${detailItems.length}，失败 ${detailFailures.length}，当前间隔 ${detailDelay}ms）`,
            );
          }
        }
      }

      if (detailFailures.length > 0) {
        const sample = detailFailures
          .slice(0, 5)
          .map((failure) => `${failure.code}(${failure.error})`)
          .join('、');
        warnings.push(`${detailFailures.length} 个详情页抓取失败，下次运行会重试：${sample}`);
      }
    } catch (err) {
      warnings.push(`sitemap/详情补齐失败（不影响首页数据入库）：${err.message}`);
    }
  }
  for (const warning of warnings) console.warn('[sync] 警告:', warning);

  // ---------- 4. 合并入库 ----------
  const result = mergeCatalog(data, {
    homeItems: homePage.items,
    fetchedItems: detailItems,
    genres: homePage.genres,
    avatars: homePage.avatars,
    genreMaps: [homePage.genres, ...detailGenreMaps],
    avatarMaps: [homePage.avatars, ...detailAvatarMaps],
    nyaa: homePage.nyaa,
  });

  const changed = JSON.stringify(data) !== before;

  if (changed) {
    data.updated_at = new Date().toISOString();
    data._diag =
      `自动同步 ${data.updated_at} | 来源 ${opts.source} | 首页 ${homePage.items.length} 部 | ` +
      `详情页补抓 ${detailItems.length} 部 | 新增 ${result.added.length} 部 | 元数据更新 ${result.updated.length} 部 | ` +
      `共 ${data.items.length} 部`;
  }

  // ---------- 5. 写盘（原子写入） ----------
  if (changed && !opts.dryRun) atomicWrite(opts.dataFile, JSON.stringify(data) + '\n');

  const remaining = Math.max(0, pendingBackfill - detailItems.length - detailFailures.length);
  const summary = {
    source: opts.source,
    dataFile: opts.dataFile,
    changed,
    dryRun: opts.dryRun,
    added: result.added.length,
    addedCodes: result.added,
    updated: result.updated.length,
    metadata: result.metadata,
    total: data.items.length,
    homeItems: homePage.items.length,
    sitemapTotal,
    backfillAttempted,
    fetchedDetails: detailItems.length,
    detailFailures: detailFailures.length,
    remainingBackfill: remaining,
    warnings,
    checkedAt: new Date().toISOString(),
  };

  log(
    `结果: 新增 ${summary.added} 部，元数据更新 ${summary.updated} 部，` +
      `字典新增 genres=${result.metadata.genres} / avatars=${result.metadata.avatars}，` +
      `补抓详情页 ${summary.fetchedDetails} 部` +
      (summary.detailFailures ? `（失败 ${summary.detailFailures} 部）` : '') +
      `，当前共 ${summary.total} 部`,
  );
  if (remaining > 0) log(`sitemap 还剩 ${remaining} 个缺失条目未补齐，后续运行会继续`);
  if (!changed) log('数据没有变化，不写入文件');
  else if (opts.dryRun) log('（--dry-run）检测到变化，但本次不写入文件');
  else log(`已写入 ${opts.dataFile}`);
  log(`检查时间: ${summary.checkedAt}`);

  emitGithubOutputs(summary);
  return summary;
}

function emitGithubOutputs(summary) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    const lines = [
      `changed=${summary.changed}`,
      `added=${summary.added}`,
      `updated=${summary.updated}`,
      `total=${summary.total}`,
      `fetched_details=${summary.fetchedDetails}`,
      `remaining_backfill=${summary.remainingBackfill}`,
    ];
    fs.appendFileSync(outputFile, lines.join('\n') + '\n');
  }

  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    const md = [
      '## Jasna-LTX 自动同步结果',
      '',
      `- 数据源：${summary.source}`,
      `- 结果：${summary.changed ? (summary.dryRun ? '检测到变化（dry-run 未写入）' : '已更新数据文件') : '数据无变化'}`,
      `- 新增：${summary.added} 部；元数据更新：${summary.updated} 部；详情页补抓：${summary.fetchedDetails} 部${summary.detailFailures ? `（失败 ${summary.detailFailures} 部，下次重试）` : ''}`,
      `- 当前总数：${summary.total} 部；sitemap 待补齐：${summary.remainingBackfill} 部`,
      `- 检查时间（UTC）：${summary.checkedAt}`,
      ...(summary.warnings.length ? ['', '### 警告', ...summary.warnings.map((w) => `- ${w}`)] : []),
      '',
    ].join('\n');
    fs.appendFileSync(summaryFile, md + '\n');
  }
}

async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`[sync] 参数错误: ${err.message}`);
    printHelp();
    process.exitCode = 1;
    return;
  }
  if (opts.help) {
    printHelp();
    return;
  }
  try {
    await runSync(opts);
  } catch (err) {
    console.error(`[sync] 同步失败: ${err.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  DEFAULT_SOURCE,
  UNKNOWN_ACTOR,
  parseArgs,
  fetchText,
  extractSsrInit,
  extractSitemapMovieCodes,
  updateItem,
  createItem,
  mergeMetaMap,
  recomputeAggregates,
  mergeCatalog,
  atomicWrite,
  runSync,
};
