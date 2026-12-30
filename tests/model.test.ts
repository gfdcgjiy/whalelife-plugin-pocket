/*! 口袋 pocket · 单元测试。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PocketStore,
  PocketError,
  MAX_ITEMS,
  normalizeTags,
  type PocketData,
  type PocketStorage,
} from "../lib/model.ts";
import { normalizeUrl, isPrivateAddress, isPrivateHostname } from "../lib/url.ts";
import { extractHtml } from "../lib/fetch-link.ts";
import { registerTools } from "../lib/tools.ts";
import type { LinkSnapshot } from "../lib/fetch-link.ts";

function fixture(initial?: unknown, options: { failSaves?: number } = {}) {
  let raw: unknown = initial ?? {};
  let failSaves = options.failSaves ?? 0;
  const storage: PocketStorage = {
    async load() { return structuredClone(raw); },
    async save(data: PocketData) {
      if (failSaves > 0) { failSaves--; throw new Error("磁盘写入失败"); }
      raw = structuredClone(data);
    },
  };
  let tick = 0;
  let current = new Date("2026-12-30T00:00:00.000Z");
  let id = 0;
  let fetcher: (url: string) => Promise<LinkSnapshot> = async (url) => ({
    finalUrl: url,
    statusCode: 200,
    title: "示例文章标题",
    summary: "这是示例摘要",
    content: "第一段正文。\n第二段正文，包含 Minecraft 关键词。",
    contentType: "text/html",
  });
  const store = new PocketStore(storage, {
    now: () => new Date(current.getTime() + tick++ * 1000),
    makeId: () => `id-${++id}`,
    fetchSnapshot: (url) => fetcher(url),
  });
  return {
    store,
    storage,
    get raw() { return raw; },
    setNow(iso: string) { current = new Date(iso); ticketReset(); },
    setFetcher(fn: (url: string) => Promise<LinkSnapshot>) { fetcher = fn; },
    failNextSave(n = 1) { failSaves = n; },
  };
  function ticketReset() { tick = 0; }
}

test("文字收藏：保存、筛选、搜索、更新与删除确认", async () => {
  const f = fixture();
  const saved = await f.store.save({
    text: "今天读到一句话：做产品就是持续解决真实的问题。\n第二行补充。",
    note: "以后写文章参考",
    tags: ["写作", "#产品", "写作"],
  });
  assert.equal(saved.duplicate, false);
  assert.equal(saved.item.kind, "note");
  assert.equal(saved.item.title, "今天读到一句话：做产品就是持续解决真实的问题。");
  assert.deepEqual(saved.item.tags, ["写作", "产品"]);
  assert.equal(saved.item.snapshotStatus, "none");
  assert.equal(saved.item.favorite, false);
  assert.equal(saved.item.read, false);

  let page = await f.store.list({ status: "unread", query: "真实的问题" });
  assert.equal(page.total, 1);
  assert.equal(page.items[0].id, saved.item.id);
  assert.match(page.items[0].snippet, /真实的问题/);
  assert.equal(page.unreadCount, 1);
  assert.equal(page.favoriteCount, 0);
  assert.deepEqual(page.tags.map((t) => t.name).sort(), ["产品", "写作"].sort());

  page = await f.store.list({ tag: "产品" });
  assert.equal(page.total, 1);
  page = await f.store.list({ tag: "不存在" });
  assert.equal(page.total, 0);

  const updated = await f.store.update(saved.item.id, { read: true, favorite: true, note: "新备注" });
  assert.equal(updated.read, true);
  assert.equal(updated.favorite, true);
  assert.equal(updated.note, "新备注");
  page = await f.store.list({ status: "favorite" });
  assert.equal(page.total, 1);
  page = await f.store.list({ status: "read" });
  assert.equal(page.total, 1);
  page = await f.store.list({ status: "unread" });
  assert.equal(page.total, 0);

  await assert.rejects(() => f.store.remove(saved.item.id, false), (error: unknown) => error instanceof PocketError && error.code === "invalid");
  const removed = await f.store.remove(saved.item.id, true);
  assert.equal(removed.id, saved.item.id);
  assert.equal((await f.store.list({})).total, 0);
});

test("链接收藏：抓取快照、同一链接去重更新、抓取失败也保留链接", async () => {
  const f = fixture();
  const first = await f.store.save({ url: "Example.com/article#part-1", note: "先收藏", tags: ["参考"] });
  assert.equal(first.duplicate, false);
  assert.equal(first.item.url, "https://example.com/article");
  assert.equal(first.item.title, "示例文章标题");
  assert.equal(first.item.snapshotStatus, "fetched");
  assert.match(first.item.content, /Minecraft/);
  assert.equal(first.item.fetchedAt !== null, true);

  f.setFetcher(async (url) => ({
    finalUrl: url,
    statusCode: 200,
    title: "更新后的标题",
    summary: "更新后的摘要",
    content: "更新后的正文",
    contentType: "text/html",
  }));
  const again = await f.store.save({ url: "https://example.com/article", note: "新备注", tags: ["新标签"] });
  assert.equal(again.duplicate, true);
  assert.equal(again.item.id, first.item.id);
  assert.equal(again.item.title, "更新后的标题");
  assert.equal(again.item.note, "新备注");
  assert.deepEqual(again.item.tags, ["参考", "新标签"]);
  assert.equal(again.item.content, "更新后的正文");
  assert.equal((await f.store.list({})).total, 1);

  f.setFetcher(async () => { throw new Error("网页抓取超时。"); });
  const failed = await f.store.save({ url: "https://blocked.example/nope" });
  assert.equal(failed.item.kind, "link");
  assert.equal(failed.item.snapshotStatus, "failed");
  assert.equal(failed.item.snapshotError, "网页抓取超时。");
  assert.equal(failed.item.content, "");
  assert.equal(failed.item.title, "blocked.example");

  // 已有正文时刷新失败，不清空旧快照。
  const refreshed = await f.store.save({ url: "https://example.com/article" });
  assert.equal(refreshed.duplicate, true);
  assert.equal(refreshed.item.snapshotStatus, "fetched");
  assert.equal(refreshed.item.content, "更新后的正文");
});

test("输入校验：一次只收一种内容、标签与长度边界、URL 限制", async () => {
  const f = fixture();
  await assert.rejects(() => f.store.save({}), (e: unknown) => e instanceof PocketError && e.code === "invalid");
  await assert.rejects(() => f.store.save({ url: "https://a.com", text: "同时" }), /一次只能/);
  await assert.rejects(() => f.store.save({ url: "javascript:alert(1)" }), /只支持 http\/https/);
  await assert.rejects(() => f.store.save({ text: "x".repeat(20_001) }), /最多 20000 字/);
  assert.throws(() => normalizeTags(Array.from({ length: 11 }, (_, i) => `t${i}`)), /最多 10 个标签/);
  assert.deepEqual(normalizeTags("a, #b，a"), ["a", "b"]);

  assert.equal(normalizeUrl("example.com/path#x"), "https://example.com/path");
  assert.equal(isPrivateAddress("127.0.0.1"), true);
  assert.equal(isPrivateAddress("10.0.0.8"), true);
  assert.equal(isPrivateAddress("172.20.1.1"), true);
  assert.equal(isPrivateAddress("192.168.1.2"), true);
  assert.equal(isPrivateAddress("169.254.169.254"), true);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  assert.equal(isPrivateAddress("::1"), true);
  assert.equal(isPrivateAddress("fd00::1"), true);
  assert.equal(isPrivateAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateAddress("::ffff:7f00:1"), true);
  assert.equal(isPrivateAddress("::ffff:192.168.1.1"), true);
  assert.equal(isPrivateAddress("::ffff:8.8.8.8"), false);
  assert.equal(isPrivateAddress("::127.0.0.1"), true);
  assert.equal(isPrivateAddress("2001:db8::1"), true);
  assert.equal(isPrivateAddress("64:ff9b::7f00:1"), true);
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
  assert.equal(isPrivateHostname("localhost"), true);
  assert.equal(isPrivateHostname("[::ffff:127.0.0.1]"), true);
  assert.equal(isPrivateHostname("foo.local"), true);
  assert.equal(isPrivateHostname("example.com"), false);
});

test("私有地址拦截：IPv4 映射/兼容 IPv6 与非公开域名解析结果", async () => {
  const { assertPublicUrl } = await import("../lib/url.ts");
  for (const url of [
    "http://127.0.0.1:9281/",
    "http://localhost:9281/",
    "http://[::1]:9281/",
    "http://[::ffff:127.0.0.1]:9281/",
    "http://[::ffff:7f00:1]:9281/",
    "http://[0:0:0:0:0:ffff:7f00:1]:9281/",
    "http://[::ffff:192.168.1.1]/",
    "http://[::127.0.0.1]:9281/",
    "http://2130706433:9281/",
    "http://0x7f000001:9281/",
    "http://0177.0.0.1:9281/",
    "http://169.254.169.254/latest/meta-data/",
    "http://[fe80::1]/",
    "http://[fc00::1]/",
    "http://[2001:db8::1]/",
  ]) {
    await assert.rejects(() => assertPublicUrl(url), /公开网页|本机或局域网/, url);
  }
  const publicUrl = await assertPublicUrl("https://example.com/a#hash");
  assert.equal(publicUrl.href, "https://example.com/a");
});

test("分页、排序与存储失败回滚", async () => {
  const f = fixture();
  for (let i = 1; i <= 5; i++) {
    await f.store.save({ text: `笔记 ${i}`, tags: i % 2 ? ["奇数"] : [] });
  }
  const page1 = await f.store.list({ limit: 2, offset: 0 });
  const page2 = await f.store.list({ limit: 2, offset: 2 });
  assert.equal(page1.total, 5);
  assert.equal(page1.items.length, 2);
  assert.equal(page2.items.length, 2);
  assert.equal(new Set([...page1.items, ...page2.items].map((i) => i.id)).size, 4);
  const all = await f.store.list({ query: "笔记" });
  assert.equal(all.total, 5);
  assert.match(all.items[0].title, /笔记 5/);

  f.failNextSave();
  await assert.rejects(() => f.store.save({ text: "这次不应当落盘" }), (e: unknown) => e instanceof PocketError && e.code === "storage");
  assert.equal((await f.store.list({})).total, 5);
  const after = await f.store.save({ text: "下一次正常" });
  assert.equal(after.item.title, "下一次正常");
  assert.equal((await f.store.list({})).total, 6);
});

test("容量上限与导入导出", async () => {
  const f = fixture();
  const one = await f.store.save({ text: "第一条", tags: ["a"] });
  await f.store.update(one.item.id, { favorite: true, read: true });
  const exported = await f.store.exportData();
  assert.equal(exported.items.length, 1);

  const g = fixture();
  const imported = await g.store.importData(exported);
  assert.deepEqual(imported, { added: 1, skipped: 0, total: 1 });
  const duplicate = await g.store.importData(exported);
  assert.equal(duplicate.added, 0);
  assert.equal(duplicate.skipped, 1);
  await assert.rejects(() => g.store.importData({ items: "bad" }), /items 列表/);
  await assert.rejects(() => g.store.importData({ items: [{ kind: "link", title: "x", url: "javascript:alert(1)" }] }), /只支持 http/);

  const huge = fixture({ schemaVersion: 1, updatedAt: null, items: Array.from({ length: MAX_ITEMS }, (_, i) => ({
    id: `old-${i}`, kind: "note", url: null, title: `旧 ${i}`, note: "", tags: [], summary: "", content: "x",
    snapshotStatus: "none", snapshotError: null, fetchedAt: null, favorite: false, read: false,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  })) });
  await assert.rejects(() => huge.store.save({ text: "满了" }), (e: unknown) => e instanceof PocketError && e.code === "limit");
});

test("HTML 正文提取：标题、描述、去掉脚本导航并解码实体", () => {
  const html = `<!doctype html><html><head>
    <title> 原始 &amp; 标题 </title>
    <meta property="og:title" content="分享标题">
    <meta name="description" content="页面摘要 &quot;一句话&quot;">
  </head><body>
    <nav>首页 登录</nav>
    <article>
      <h1>文章大标题</h1>
      <p>第一段&nbsp;内容 &mdash; 有实体 &#x4e2d;。</p>
      <script>alert('no')</script>
      <p>第二段<br>换行内容。</p>
    </article>
    <footer>页脚版权</footer>
  </body></html>`;
  const out = extractHtml(html, "https://example.com/a");
  assert.equal(out.title, "分享标题");
  assert.equal(out.summary, '页面摘要 "一句话"');
  assert.match(out.content, /文章大标题/);
  assert.match(out.content, /第一段 内容 — 有实体 中。/);
  assert.match(out.content, /第二段/);
  assert.doesNotMatch(out.content, /alert|首页|页脚/);
});

test("恶意 HTML 不会触发平方级正则退化，未闭合脚本不会泄漏正文", () => {
  const unclosed = extractHtml("<p>可见正文</p><script>window.evil = 1;", "https://example.com/");
  assert.match(unclosed.content, /可见正文/);
  assert.doesNotMatch(unclosed.content, /window\.evil/);
  const unclosedComment = extractHtml("<p>正文</p><!-- 注释没有结束", "https://example.com/");
  assert.match(unclosedComment.content, /正文/);
  const hostile = "<script>".repeat(125_000); // 1,000,000 字符
  const started = performance.now();
  const result = extractHtml(hostile, "https://example.com/");
  const elapsed = performance.now() - started;
  assert.equal(result.content, "");
  assert.ok(elapsed < 1000, `hostile HTML took ${elapsed}ms`);
});

test("模型工具注册：名称、危险级别与基本调用", async () => {
  const f = fixture();
  const tools = new Map<string, any>();
  const ctx: any = { tools: { register(definition: any) { tools.set(definition.name, definition); } } };
  registerTools(ctx, f.store);
  assert.deepEqual([...tools.keys()].sort(), ["pocket_get", "pocket_remove", "pocket_save", "pocket_search", "pocket_update"]);
  assert.equal(tools.get("pocket_save").danger, "ask");
  assert.equal(tools.get("pocket_search").danger, "safe");

  const saved = await tools.get("pocket_save").run({ text: "工具保存测试", tags: ["工具"] });
  assert.equal(saved.ok, true);
  assert.equal(saved.item.kind, "note");
  const search = await tools.get("pocket_search").run({ query: "工具", limit: 5 });
  assert.equal(search.ok, true);
  assert.equal(search.count, 1);
  const got = await tools.get("pocket_get").run({ id: saved.item.id, length: 200 });
  assert.equal(got.ok, true);
  assert.match(got.content, /工具保存测试/);
  const removed = await tools.get("pocket_remove").run({ id: saved.item.id, confirm: true });
  assert.equal(removed.ok, true);
  const gone = await tools.get("pocket_get").run({ id: saved.item.id });
  assert.equal(gone.ok, false);
  assert.equal(gone.error, "not_found");
});

test("控制台页面包含响应式基础与独立资源路径", () => {
  const html = readFileSync(new URL("../ui/index.html", import.meta.url), "utf8");
  const js = readFileSync(new URL("../ui/app.js", import.meta.url), "utf8");
  assert.match(html, /name="viewport"/);
  assert.match(html, /\/ui\/plugin-base\.css/);
  assert.match(html, /\/plugins\/pocket\/app\.js/);
  assert.match(html, /\/plugins\/pocket\/app\.css/);
  assert.doesNotMatch(js, /innerHTML/);
  assert.doesNotMatch(js, /window\.parent/);
});