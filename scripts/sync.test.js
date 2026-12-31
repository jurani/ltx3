'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  extractSsrInit,
  extractSitemapMovieCodes,
  mergeCatalog,
  createItem,
  updateItem,
  recomputeAggregates,
  UNKNOWN_ACTOR,
} = require('./sync.js');

const baseData = () => ({
  genres: { 'c1=86': ['企畫', 'Planned', '企画'] },
  avatars: { JULIA: 'https://example.test/julia.jpg' },
  buzz: {},
  items: [
    {
      actors: ['JULIA'],
      added_at: 1700000000000,
      code: 'OLD-001',
      comments: 1,
      cover: 'https://example.test/old.jpg',
      date: '2020-01-01',
      director: '',
      genres: ['c1=86'],
      likers: 0,
      link: 'ed2k://|file|OLD-001.mp4|100|AAAA|/',
      linkPending: false,
      linkType: 'ed2k',
      links: ['ed2k://|file|OLD-001.mp4|100|AAAA|/'],
      lists: 1,
      maker: 'Maker',
      missing: false,
      pending: false,
      pending_links: ['ed2k://|file|OLD-001-pending.mp4|200|BBBB|/'],
      people: 1,
      rawScore: 4.5,
      resources: [{ link: 'ed2k://|file|OLD-001.mp4|100|AAAA|/', type: 'ed2k' }],
      score: 4.9,
      shot: 'https://example.test/old-shot.jpg',
      size: 100,
      subtitle: '',
      title: '旧标题',
      title_zh: '旧标题',
      url: '',
      votes: 10,
      waiting: false,
    },
  ],
  updated_at: '2026-01-01T00:00:00.000Z',
  nyaa: null,
});

const srcItem = (overrides = {}) => ({
  code: 'NEW-001',
  title: '新标题',
  title_zh: '新中文标题',
  actors: ['新演员'],
  date: '2026-12-30',
  maker: '新片商',
  cover: 'https://example.test/new.jpg',
  url: 'https://example.test/v/new',
  score: 4.2,
  votes: 100,
  pending: false,
  shot: 'https://example.test/new-shot.jpg',
  missing: false,
  waiting: false,
  added_at: 1798000000000,
  director: '导演',
  genres: ['c1=86', 'c7=28'],
  subtitle: 'https://example.test/new.srt',
  link: '',
  linkPending: false,
  linkType: null,
  size: 123,
  rawScore: 4.4,
  comments: 2,
  people: 2,
  likers: 1,
  lists: 3,
  ...overrides,
});

test('extractSsrInit 解析 __LTX_INIT__ 中的 JSON', () => {
  const html = '<html><body><script type="application/json" id="__LTX_INIT__">{"firstPage":{"items":[{"code":"AAA-001"}]}}</script></body></html>';
  const init = extractSsrInit(html);
  assert.deepEqual(init, { firstPage: { items: [{ code: 'AAA-001' }] } });
});

test('extractSsrInit 对缺失或损坏的数据返回 null', () => {
  assert.equal(extractSsrInit('<html></html>'), null);
  assert.equal(extractSsrInit('<script id="__LTX_INIT__">{bad json</script>'), null);
  assert.equal(extractSsrInit(undefined), null);
});

test('extractSitemapMovieCodes 只提取 /movie/ 条目、解码并去重', () => {
  const xml = [
    '<?xml version="1.0"?><urlset>',
    '<url><loc>https://ltxlib.dpdns.org/</loc></url>',
    '<url><loc>https://ltxlib.dpdns.org/playlist</loc></url>',
    '<url><loc>https://ltxlib.dpdns.org/movie/ABC-001</loc></url>',
    '<url><loc>https://ltxlib.dpdns.org/movie/ABC-002</loc></url>',
    '<url><loc>https://ltxlib.dpdns.org/movie/ABC-001</loc></url>',
    '<url><loc>https://ltxlib.dpdns.org/movie/%E6%97%A5%E6%9C%AC-003</loc></url>',
    '<url><loc>https://ltxlib.dpdns.org/?actor=JULIA</loc></url>',
    '</urlset>',
  ].join('\n');
  assert.deepEqual(extractSitemapMovieCodes(xml), ['ABC-001', 'ABC-002', '日本-003']);
});

test('mergeCatalog 新增条目并合并字典、重算统计', () => {
  const data = baseData();
  const result = mergeCatalog(data, {
    homeItems: [srcItem()],
    genres: { 'c7=28': ['素人', 'Amateur', '素人'] },
    avatars: { 新演员: 'https://example.test/new-actor.jpg' },
  });

  assert.deepEqual(result.added, ['NEW-001']);
  assert.deepEqual(result.updated, []);
  assert.equal(result.metadata.genres, 1);
  assert.equal(result.metadata.avatars, 1);
  assert.equal(data.items.length, 2);

  const created = data.items.find((item) => item.code === 'NEW-001');
  assert.equal(created.title_zh, '新中文标题');
  assert.equal(created.link, '');
  assert.deepEqual(created.links, []);
  assert.deepEqual(created.pending_links, []);
  assert.deepEqual(created.resources, []);
  assert.equal(created.size, 123);
  assert.equal(created.comments, 2);

  assert.deepEqual(data.genres['c7=28'], ['素人', 'Amateur', '素人']);
  assert.equal(data.avatars['新演员'], 'https://example.test/new-actor.jpg');

  assert.deepEqual(data.actorTotals, [
    ['JULIA', 1],
    ['新演员', 1],
  ]);
  assert.deepEqual(data.genreTotals, [
    ['c1=86', 2],
    ['c7=28', 1],
  ]);
});

test('mergeCatalog 更新元数据但永不覆盖本地已有下载链接', () => {
  const data = baseData();
  const result = mergeCatalog(data, {
    homeItems: [
      srcItem({
        code: 'OLD-001',
        title: '改后的标题',
        title_zh: '改后的中文标题',
        score: 4.95,
        votes: 99,
        link: '',
        links: [],
        pending_links: [],
        genres: ['c1=86', 'c9=1'],
        shot: '',
        subtitle: '',
      }),
    ],
  });

  assert.deepEqual(result.added, []);
  assert.deepEqual(result.updated, ['OLD-001']);

  const item = data.items[0];
  assert.equal(item.title, '改后的标题');
  assert.equal(item.title_zh, '改后的中文标题');
  assert.equal(item.score, 4.95);
  assert.equal(item.votes, 99);
  assert.deepEqual(item.genres, ['c1=86', 'c9=1']);
  assert.equal(item.link, 'ed2k://|file|OLD-001.mp4|100|AAAA|/');
  assert.deepEqual(item.links, ['ed2k://|file|OLD-001.mp4|100|AAAA|/']);
  assert.deepEqual(item.pending_links, ['ed2k://|file|OLD-001-pending.mp4|200|BBBB|/']);
  assert.equal(item.resources.length, 1);
  assert.equal(item.shot, 'https://example.test/old-shot.jpg');
});

test('mergeCatalog 对同一份源数据重复合并是幂等的', () => {
  const data = baseData();
  const source = {
    homeItems: [srcItem(), srcItem({ code: 'OLD-001', title: '旧标题', title_zh: '旧标题', score: 4.9, votes: 10, link: '' })],
    genres: {},
    avatars: {},
  };

  const first = mergeCatalog(data, source);
  assert.deepEqual(first.added, ['NEW-001']);
  const snapshot = JSON.stringify(data);

  const second = mergeCatalog(data, source);
  assert.deepEqual(second.added, []);
  assert.deepEqual(second.updated, []);
  assert.equal(JSON.stringify(data), snapshot);
});

test('mergeCatalog 支持空演员条目并归入（未知女优）统计', () => {
  const data = { items: [], genres: {}, avatars: {} };
  mergeCatalog(data, { homeItems: [srcItem({ actors: [] })] });
  assert.deepEqual(data.actorTotals, [[UNKNOWN_ACTOR, 1]]);
});

test('updateItem 在本地完全没有链接时才补链接', () => {
  const item = createItem(srcItem({ code: 'NOLINK-001' }));
  assert.deepEqual(item.links, []);

  const filled = updateItem(item, {
    link: 'magnet:?xt=urn:btih:abc',
    linkType: 'magnet',
    linkPending: false,
  });
  assert.equal(filled, true);
  assert.equal(item.link, 'magnet:?xt=urn:btih:abc');
  assert.deepEqual(item.links, ['magnet:?xt=urn:btih:abc']);
  assert.equal(item.linkType, 'magnet');

  const overwritten = updateItem(item, {
    link: 'magnet:?xt=urn:btih:def',
    linkType: 'magnet',
  });
  assert.equal(overwritten, false);
  assert.deepEqual(item.links, ['magnet:?xt=urn:btih:abc']);
});

test('recomputeAggregates 与 insert 顺序无关', () => {
  const a = { items: [createItem(srcItem({ code: 'B', actors: ['甲'], genres: ['g1'] })), createItem(srcItem({ code: 'A', actors: ['乙'], genres: ['g1', 'g2'] }))] };
  const b = { items: [...a.items].reverse() };
  recomputeAggregates(a);
  recomputeAggregates(b);
  assert.deepEqual(a.actors, b.actors);
  assert.deepEqual(a.genreTotals, b.genreTotals);
});
