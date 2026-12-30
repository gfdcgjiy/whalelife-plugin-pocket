/*! 口袋 pocket · 控制台页面与本地 API。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { readFileSync } from "node:fs";
import type { Context } from "whalelife";
import { PocketError, summarizeItem, type PocketStore } from "./model.ts";

const BASE = "/plugins/pocket/";
const MAX_BODY = 128 * 1024;
const MAX_IMPORT_BODY = 128 * 1024 * 1024 + 64 * 1024;

const assets = new Map<string, string>();
function asset(name: string): string {
  let content = assets.get(name);
  if (content === undefined) {
    content = readFileSync(new URL(`../ui/${name}`, import.meta.url), "utf8");
    assets.set(name, content);
  }
  return content;
}

function sendJson(res: any, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function sendText(res: any, status: number, type: string, body: string): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.setHeader("Cache-Control", "no-store");
  res.end(body);
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readBody(req: any, limit: number): Promise<Buffer> {
  const declared = Number(req.headers?.["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, "请求内容过大。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "请求内容过大。");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: any, limit = MAX_BODY): Promise<any> {
  const raw = await readBody(req, limit);
  const text = raw.toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "请求不是有效的 JSON。");
  }
}

function fail(res: any, error: unknown): void {
  if (res.writableEnded) return;
  if (error instanceof HttpError) {
    sendJson(res, error.status, { ok: false, error: "invalid", message: error.message });
    return;
  }
  if (error instanceof PocketError) {
    const status = error.code === "not_found" ? 404 : error.code === "limit" ? 413 : 400;
    sendJson(res, status, { ok: false, error: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) });
    return;
  }
  if ((error as any)?.name === "AbortError" || (error as any)?.name === "WebClientDisconnectedError") return;
  sendJson(res, 500, { ok: false, error: "internal", message: "操作失败，请稍后重试。" });
}

export function registerWeb(ctx: Context, store: PocketStore): void {
  ctx.web.page(BASE, async (_req, res) => {
    try {
      sendText(res, 200, "text/html; charset=utf-8", asset("index.html"));
    } catch (error) {
      ctx.logger.warn("口袋页面加载失败", { error: error instanceof Error ? error.message : String(error) });
      sendText(res, 500, "text/plain; charset=utf-8", "口袋页面加载失败，请稍后重试。");
    }
  }, { title: "口袋", navigation: true });

  ctx.web.page(BASE + "app.js", async (_req, res) => {
    try { sendText(res, 200, "text/javascript; charset=utf-8", asset("app.js")); }
    catch { sendText(res, 500, "text/plain; charset=utf-8", "脚本加载失败。"); }
  });

  ctx.web.page(BASE + "app.css", async (_req, res) => {
    try { sendText(res, 200, "text/css; charset=utf-8", asset("app.css")); }
    catch { sendText(res, 500, "text/plain; charset=utf-8", "样式加载失败。"); }
  });

  ctx.web.api(BASE + "api/list", async (req, res) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req);
      const result = await store.list({
        query: body?.query,
        tag: body?.tag,
        status: body?.status,
        limit: body?.limit,
        offset: body?.offset,
      });
      sendJson(res, 200, { ok: true, ...result });
    } catch (error) { fail(res, error); }
  });

  ctx.web.api(BASE + "api/get", async (req, res) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req);
      const item = await store.get(body?.id);
      sendJson(res, 200, { ok: true, item });
    } catch (error) { fail(res, error); }
  });

  ctx.web.api(BASE + "api/save", async (req, res, { signal }) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req);
      const result = await store.save(body, signal);
      sendJson(res, 200, { ok: true, duplicate: result.duplicate, item: summarizeItem(result.item) });
    } catch (error) { fail(res, error); }
  });

  ctx.web.api(BASE + "api/update", async (req, res) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, 64 * 1024);
      if (typeof body?.id !== "string") throw new HttpError(400, "缺少收藏 id。");
      const patch = body.patch && typeof body.patch === "object" ? body.patch : {};
      const item = await store.update(body.id, patch);
      sendJson(res, 200, { ok: true, item: summarizeItem(item) });
    } catch (error) { fail(res, error); }
  });

  ctx.web.api(BASE + "api/delete", async (req, res) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, 8 * 1024);
      if (typeof body?.id !== "string" || !body.id.trim()) throw new HttpError(400, "缺少要删除的收藏 id。");
      const removed = await store.remove(body.id, body.confirm === true);
      sendJson(res, 200, { ok: true, removed: { id: removed.id, title: removed.title } });
    } catch (error) { fail(res, error); }
  });

  ctx.web.api(BASE + "api/export", async (req, res) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const data = await store.exportData();
      sendJson(res, 200, { ok: true, ...data });
    } catch (error) { fail(res, error); }
  });

  ctx.web.api(BASE + "api/import", async (req, res) => {
    try {
      if (req.method !== "POST") throw new HttpError(405, "请求方法不支持。");
      const body = await readJson(req, MAX_IMPORT_BODY);
      const data = body?.data && typeof body.data === "object" ? body.data : body;
      const result = await store.importData(data, "merge");
      sendJson(res, 200, { ok: true, result });
    } catch (error) { fail(res, error); }
  });
}