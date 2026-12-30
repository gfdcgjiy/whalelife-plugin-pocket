/*! 口袋 pocket · 数据模型、检索与持久化。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { randomUUID } from "node:crypto";
import { normalizeUrl } from "./url.ts";
import type { LinkSnapshot } from "./fetch-link.ts";
import { MAX_SNAPSHOT_CHARS } from "./fetch-link.ts";

export const MAX_ITEMS = 800;
export const MAX_TITLE_CHARS = 200;
export const MAX_NOTE_CHARS = 2_000;
export const MAX_TEXT_CHARS = 20_000;
export const MAX_NOTE_LINK_CHARS = 2_000;
export const MAX_TAGS = 10;
export const MAX_TAG_CHARS = 24;

export type PocketKind = "link" | "note";
export type SnapshotStatus = "fetched" | "failed" | "none";

export interface PocketItem {
  id: string;
  kind: PocketKind;
  url: string | null;
  title: string;
  note: string;
  tags: string[];
  summary: string;
  content: string;
  snapshotStatus: SnapshotStatus;
  snapshotError: string | null;
  fetchedAt: string | null;
  favorite: boolean;
  read: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PocketData {
  schemaVersion: 1;
  updatedAt: string | null;
  items: PocketItem[];
}

export interface PocketSummary {
  id: string;
  kind: PocketKind;
  url: string | null;
  title: string;
  summary: string;
  note: string;
  tags: string[];
  favorite: boolean;
  read: boolean;
  snapshotStatus: SnapshotStatus;
  snapshotError: string | null;
  fetchedAt: string | null;
  createdAt: string;
  updatedAt: string;
  contentChars: number;
  snippet?: string;
}

export interface PocketStorage {
  load(): Promise<unknown>;
  save(data: PocketData): Promise<void>;
}

export interface SaveInput {
  url?: string;
  text?: string;
  title?: string;
  note?: string;
  tags?: string[] | string;
}

export interface UpdatePatch {
  title?: string;
  note?: string;
  tags?: string[] | string;
  favorite?: boolean;
  read?: boolean;
}

export interface ListQuery {
  query?: string;
  tag?: string;
  status?: "all" | "unread" | "read" | "favorite";
  limit?: number;
  offset?: number;
}

export interface PocketOptions {
  now?: () => Date;
  makeId?: () => string;
  fetchSnapshot?: (url: string, signal?: AbortSignal) => Promise<LinkSnapshot>;
}

export class PocketError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "PocketError";
    this.code = code;
    this.details = details;
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  let rawList: unknown[];
  if (Array.isArray(value)) rawList = value;
  else if (typeof value === "string") rawList = value.split(/[,，]/);
  else throw new PocketError("invalid", "tags 必须是字符串数组。");
  const output: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    if (typeof raw !== "string") throw new PocketError("invalid", "每个标签都必须是文字。");
    const cleaned = raw.trim().replace(/^#+/, "").trim();
    if (!cleaned) continue;
    if (cleaned.length > MAX_TAG_CHARS) throw new PocketError("invalid", `单个标签最多 ${MAX_TAG_CHARS} 字。`);
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(cleaned);
  }
  if (output.length > MAX_TAGS) throw new PocketError("invalid", `最多 ${MAX_TAGS} 个标签。`);
  return output;
}

function cleanOptionalText(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new PocketError("invalid", `${field} 必须是文字。`);
  const text = value.trim();
  if (text.length > max) throw new PocketError("invalid", `${field}最多 ${max} 字。`);
  return text;
}

function requireOptional(value: unknown, field: string): string {
  if (typeof value !== "string") throw new PocketError("invalid", `${field} 必须是文字。`);
  return value.trim();
}

function shortTitleFromText(text: string): string {
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) || "文字收藏";
  return firstLine.length > 60 ? firstLine.slice(0, 60).trimEnd() + "…" : firstLine;
}

function summaryFromText(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 220 ? flat.slice(0, 220).trimEnd() + "…" : flat;
}

function normalizeStoredItem(raw: any): PocketItem | null {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
  if (!id) return null;
  const kind: PocketKind = raw.kind === "note" ? "note" : "link";
  let url: string | null = null;
  if (kind === "link" && typeof raw.url === "string") {
    try { url = normalizeUrl(raw.url); } catch { url = null; }
  }
  const content = typeof raw.content === "string" ? raw.content : "";
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, MAX_TITLE_CHARS) : (url || "未命名收藏");
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t: unknown): t is string => typeof t === "string").slice(0, MAX_TAGS) : [];
  const snapshotStatus: SnapshotStatus = raw.snapshotStatus === "fetched" || raw.snapshotStatus === "failed" || raw.snapshotStatus === "none" ? raw.snapshotStatus : (kind === "note" ? "none" : "failed");
  const now = new Date().toISOString();
  return {
    id,
    kind,
    url,
    title,
    note: typeof raw.note === "string" ? raw.note.slice(0, MAX_NOTE_CHARS) : "",
    tags,
    summary: typeof raw.summary === "string" ? raw.summary : summaryFromText(content),
    content,
    snapshotStatus,
    snapshotError: typeof raw.snapshotError === "string" ? raw.snapshotError : null,
    fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt : null,
    favorite: raw.favorite === true,
    read: raw.read === true,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : now,
  };
}

export function normalizePocketData(raw: unknown): PocketData {
  const input = raw && typeof raw === "object" ? raw as any : {};
  const items = Array.isArray(input.items)
    ? input.items.map(normalizeStoredItem).filter((item: PocketItem | null): item is PocketItem => Boolean(item))
    : [];
  return {
    schemaVersion: 1,
    updatedAt: typeof input.updatedAt === "string" ? input.updatedAt : null,
    items: items.slice(0, MAX_ITEMS),
  };
}

export function summarizeItem(item: PocketItem, snippet?: string): PocketSummary {
  return toSummary(item, snippet);
}

function toSummary(item: PocketItem, snippet?: string): PocketSummary {
  return {
    id: item.id,
    kind: item.kind,
    url: item.url,
    title: item.title,
    summary: item.summary,
    note: item.note,
    tags: [...item.tags],
    favorite: item.favorite,
    read: item.read,
    snapshotStatus: item.snapshotStatus,
    snapshotError: item.snapshotError,
    fetchedAt: item.fetchedAt,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    contentChars: item.content.length,
    ...(snippet !== undefined ? { snippet } : {}),
  };
}

function haystack(item: PocketItem): string {
  return [item.title, item.url || "", item.tags.join(" "), item.note, item.summary, item.content].join("\n").toLowerCase();
}

function buildSnippet(item: PocketItem, terms: string[]): string {
  const source = (item.content || item.summary || item.note || "").replace(/\s+/g, " ").trim();
  if (!source) return "";
  const lower = source.toLowerCase();
  let index = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (index < 0 || found < index)) index = found;
  }
  if (index < 0) return source.length > 150 ? source.slice(0, 150) + "…" : source;
  const start = Math.max(0, index - 55);
  const end = Math.min(source.length, index + 105);
  return `${start > 0 ? "…" : ""}${source.slice(start, end)}${end < source.length ? "…" : ""}`;
}

function parseQueryTerms(query: unknown): string[] {
  if (typeof query !== "string") return [];
  return [...new Set(query.trim().toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8);
}

export class PocketStore {
  private storage: PocketStorage;
  private options: Required<Pick<PocketOptions, "now" | "makeId">> & PocketOptions;
  private cache: PocketData | null = null;
  private tail: Promise<void> = Promise.resolve();

  constructor(storage: PocketStorage, options: PocketOptions = {}) {
    this.storage = storage;
    this.options = {
      ...options,
      now: options.now ?? (() => new Date()),
      makeId: options.makeId ?? (() => randomUUID()),
    };
  }

  private now(): Date {
    return this.options.now();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private async serial<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    const previous = this.tail;
    this.tail = previous.then(() => turn);
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async loaded(): Promise<PocketData> {
    if (!this.cache) this.cache = normalizePocketData(await this.storage.load());
    return this.cache;
  }

  private async mutate<T>(fn: (draft: PocketData, nowIso: string) => T | Promise<T>): Promise<T> {
    return this.serial(async () => {
      const current = await this.loaded();
      const draft = clone(current);
      const nowIso = this.nowIso();
      const value = await fn(draft, nowIso);
      draft.updatedAt = nowIso;
      try {
        await this.storage.save(draft);
      } catch (error) {
        throw new PocketError("storage", `保存失败：${error instanceof Error ? error.message : String(error)}`);
      }
      this.cache = draft;
      return value;
    });
  }

  async save(input: SaveInput, signal?: AbortSignal): Promise<{ item: PocketItem; duplicate: boolean }> {
    if (!input || typeof input !== "object") throw new PocketError("invalid", "请提供要收藏的内容。");
    const hasUrl = typeof input.url === "string" && input.url.trim().length > 0;
    const hasText = typeof input.text === "string" && input.text.trim().length > 0;
    if (hasUrl && hasText) throw new PocketError("invalid", "一次只能收藏一个链接或一段文字。");
    if (!hasUrl && !hasText) throw new PocketError("invalid", "请提供网页链接或要收藏的文字。");
    const tags = normalizeTags(input.tags);
    const note = cleanOptionalText(input.note, "备注", MAX_NOTE_CHARS);
    if (input.title !== undefined && input.title !== null && typeof input.title !== "string") throw new PocketError("invalid", "标题必须是文字。");
    const inputTitle = cleanOptionalText(input.title, "标题", MAX_TITLE_CHARS);

    if (!hasUrl) {
      const text = requireOptional(input.text, "文字");
      if (!text) throw new PocketError("invalid", "收藏的文字不能为空。");
      if (text.length > MAX_TEXT_CHARS) throw new PocketError("invalid", `一段文字最多 ${MAX_TEXT_CHARS} 字。`);
      return this.mutate((draft, nowIso) => {
        if (draft.items.length >= MAX_ITEMS) throw new PocketError("limit", `口袋最多保存 ${MAX_ITEMS} 条，请先删掉一些旧收藏。`);
        const item: PocketItem = {
          id: this.options.makeId(),
          kind: "note",
          url: null,
          title: inputTitle || shortTitleFromText(text),
          note,
          tags,
          summary: summaryFromText(text),
          content: text,
          snapshotStatus: "none",
          snapshotError: null,
          fetchedAt: null,
          favorite: false,
          read: false,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        draft.items.unshift(item);
        return { item: clone(item), duplicate: false };
      });
    }

    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeUrl(input.url!);
    } catch (error) {
      throw new PocketError("invalid", error instanceof Error ? error.message : "不是有效的网址。");
    }
    let snapshot: LinkSnapshot | null = null;
    let snapshotError: string | null = null;
    if (this.options.fetchSnapshot) {
      try {
        snapshot = await this.options.fetchSnapshot(normalizedUrl, signal);
        if (snapshot.content.length > MAX_SNAPSHOT_CHARS) {
          snapshot = { ...snapshot, content: snapshot.content.slice(0, MAX_SNAPSHOT_CHARS).trimEnd() + "\n\n…（页面较长，快照已截断）" };
        }
      } catch (error) {
        snapshotError = error instanceof Error ? error.message : String(error);
        snapshot = null;
      }
    }

    return this.mutate((draft, nowIso) => {
      const existing = draft.items.find((item) => item.kind === "link" && item.url === normalizedUrl);
      if (existing) {
        if (inputTitle) existing.title = inputTitle;
        if (note) existing.note = note;
        existing.tags = normalizeTags([...existing.tags, ...tags]);
        if (snapshot) {
          existing.title = inputTitle || snapshot.title || existing.title;
          existing.summary = snapshot.summary;
          existing.content = snapshot.content;
          existing.snapshotStatus = "fetched";
          existing.snapshotError = null;
          existing.fetchedAt = nowIso;
        } else if (!existing.content) {
          existing.snapshotStatus = "failed";
          existing.snapshotError = snapshotError || "没有配置网页抓取。";
        }
        existing.updatedAt = nowIso;
        return { item: clone(existing), duplicate: true };
      }
      if (draft.items.length >= MAX_ITEMS) throw new PocketError("limit", `口袋最多保存 ${MAX_ITEMS} 条，请先删掉一些旧收藏。`);
      let fallbackTitle = normalizedUrl;
      try { fallbackTitle = new URL(normalizedUrl).hostname; } catch { /* normalized URL is always valid */ }
      const item: PocketItem = {
        id: this.options.makeId(),
        kind: "link",
        url: normalizedUrl,
        title: inputTitle || snapshot?.title || fallbackTitle,
        note,
        tags,
        summary: snapshot?.summary || "",
        content: snapshot?.content || "",
        snapshotStatus: snapshot ? "fetched" : "failed",
        snapshotError: snapshot ? null : (snapshotError || "没有配置网页抓取。"),
        fetchedAt: snapshot ? nowIso : null,
        favorite: false,
        read: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      draft.items.unshift(item);
      return { item: clone(item), duplicate: false };
    });
  }

  async list(input: ListQuery = {}): Promise<{ total: number; items: PocketSummary[]; unreadCount: number; favoriteCount: number; tags: Array<{ name: string; count: number }>; offset: number; limit: number }> {
    if (!input || typeof input !== "object") throw new PocketError("invalid", "查询参数无效。");
    const terms = parseQueryTerms(input.query);
    const tagFilter = typeof input.tag === "string" ? input.tag.trim().replace(/^#+/, "").toLowerCase() : "";
    const status = input.status ?? "all";
    if (!["all", "unread", "read", "favorite"].includes(status)) throw new PocketError("invalid", "筛选状态无效。");
    const limit = Math.max(1, Math.min(100, Number.isFinite(input.limit) ? Math.trunc(input.limit!) : 30));
    const offset = Math.max(0, Math.min(100_000, Number.isFinite(input.offset) ? Math.trunc(input.offset!) : 0));
    return this.serial(async () => {
      const data = await this.loaded();
      const all = data.items;
      const tagCounts = new Map<string, { name: string; count: number }>();
      for (const item of all) {
        for (const tag of item.tags) {
          const key = tag.toLowerCase();
          const entry = tagCounts.get(key) ?? { name: tag, count: 0 };
          entry.count++;
          tagCounts.set(key, entry);
        }
      }
      const scored: Array<{ item: PocketItem; score: number; snippet: string }> = [];
      for (const item of all) {
        if (status === "unread" && item.read) continue;
        if (status === "read" && !item.read) continue;
        if (status === "favorite" && !item.favorite) continue;
        if (tagFilter && !item.tags.some((tag) => tag.toLowerCase() === tagFilter)) continue;
        let score = 0;
        if (terms.length) {
          const full = haystack(item);
          if (!terms.every((term) => full.includes(term))) continue;
          const title = item.title.toLowerCase();
          const tags = item.tags.join(" ").toLowerCase();
          const note = item.note.toLowerCase();
          const summary = item.summary.toLowerCase();
          const content = item.content.toLowerCase();
          for (const term of terms) {
            const count = (text: string) => text.split(term).length - 1;
            score += Math.min(5, count(title)) * 20 + Math.min(5, count(tags)) * 15 + Math.min(5, count(note)) * 10 + Math.min(5, count(summary)) * 5 + Math.min(5, count(content));
          }
        }
        scored.push({ item, score, snippet: terms.length ? buildSnippet(item, terms) : (item.summary || item.note).slice(0, 160) });
      }
      scored.sort((a, b) => b.score - a.score || b.item.updatedAt.localeCompare(a.item.updatedAt));
      return {
        total: scored.length,
        items: scored.slice(offset, offset + limit).map(({ item, snippet }) => toSummary(item, snippet)),
        unreadCount: all.filter((item) => !item.read).length,
        favoriteCount: all.filter((item) => item.favorite).length,
        tags: [...tagCounts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN")),
        offset,
        limit,
      };
    });
  }

  async get(id: string): Promise<PocketItem> {
    if (typeof id !== "string" || !id.trim()) throw new PocketError("invalid", "请提供收藏 id。");
    return this.serial(async () => {
      const data = await this.loaded();
      const item = data.items.find((entry) => entry.id === id.trim());
      if (!item) throw new PocketError("not_found", "没有找到这条收藏。");
      return clone(item);
    });
  }

  async update(id: string, patch: UpdatePatch): Promise<PocketItem> {
    if (typeof id !== "string" || !id.trim()) throw new PocketError("invalid", "请提供收藏 id。");
    if (!patch || typeof patch !== "object") throw new PocketError("invalid", "没有要修改的内容。");
    const changes: Partial<PocketItem> = {};
    if (patch.title !== undefined) {
      if (typeof patch.title !== "string" || !patch.title.trim()) throw new PocketError("invalid", "标题不能为空。");
      changes.title = cleanOptionalText(patch.title, "标题", MAX_TITLE_CHARS);
    }
    if (patch.note !== undefined) changes.note = cleanOptionalText(patch.note, "备注", MAX_NOTE_CHARS);
    if (patch.tags !== undefined) changes.tags = normalizeTags(patch.tags);
    if (patch.favorite !== undefined) {
      if (typeof patch.favorite !== "boolean") throw new PocketError("invalid", "favorite 必须是布尔值。");
      changes.favorite = patch.favorite;
    }
    if (patch.read !== undefined) {
      if (typeof patch.read !== "boolean") throw new PocketError("invalid", "read 必须是布尔值。");
      changes.read = patch.read;
    }
    if (Object.keys(changes).length === 0) throw new PocketError("invalid", "没有可修改的字段。");
    return this.mutate((draft, nowIso) => {
      const item = draft.items.find((entry) => entry.id === id.trim());
      if (!item) throw new PocketError("not_found", "没有找到这条收藏。");
      Object.assign(item, changes);
      item.updatedAt = nowIso;
      return clone(item);
    });
  }

  async remove(id: string, confirm: boolean): Promise<PocketSummary> {
    if (typeof id !== "string" || !id.trim()) throw new PocketError("invalid", "请提供收藏 id。");
    if (confirm !== true) throw new PocketError("invalid", "删除收藏需要 confirm: true。");
    return this.mutate((draft) => {
      const index = draft.items.findIndex((entry) => entry.id === id.trim());
      if (index < 0) throw new PocketError("not_found", "没有找到这条收藏。");
      const [removed] = draft.items.splice(index, 1);
      return toSummary(removed);
    });
  }

  async exportData(): Promise<{ schemaVersion: 1; exportedAt: string; items: PocketItem[] }> {
    return this.serial(async () => {
      const data = await this.loaded();
      return { schemaVersion: 1, exportedAt: this.nowIso(), items: clone(data.items) };
    });
  }

  async importData(raw: unknown, mode: "merge" = "merge"): Promise<{ added: number; skipped: number; total: number }> {
    if (mode !== "merge") throw new PocketError("invalid", "只支持合并导入。");
    const input = raw && typeof raw === "object" ? raw as any : null;
    if (!input || !Array.isArray(input.items)) throw new PocketError("invalid", "导入文件缺少 items 列表。");
    if (input.items.length > MAX_ITEMS * 2) throw new PocketError("invalid", "导入文件条目太多。");
    let added = 0;
    let skipped = 0;
    const total = await this.mutate((draft, nowIso) => {
      const existingIds = new Set(draft.items.map((item) => item.id));
      const existingUrls = new Set(draft.items.filter((item) => item.url).map((item) => item.url));
      for (const rawItem of input.items) {
        if (!rawItem || typeof rawItem !== "object") throw new PocketError("invalid", "导入文件里有无效条目。");
        const kind: PocketKind = rawItem.kind === "note" ? "note" : "link";
        if (kind === "link" && rawItem.kind !== "link") throw new PocketError("invalid", "导入条目的类型无效。");
        const rawTitle = typeof rawItem.title === "string" ? rawItem.title.trim() : "";
        if (!rawTitle) throw new PocketError("invalid", "导入条目缺少标题。");
        if (rawTitle.length > MAX_TITLE_CHARS) throw new PocketError("invalid", "导入条目标题过长。");
        let url: string | null = null;
        if (kind === "link") {
          if (typeof rawItem.url !== "string" || !rawItem.url.trim()) throw new PocketError("invalid", "导入的链接条目缺少网址。");
          try { url = normalizeUrl(rawItem.url); } catch (error) { throw new PocketError("invalid", error instanceof Error ? error.message : "导入的网址无效。"); }
          if (existingUrls.has(url)) { skipped++; continue; }
        }
        const content = typeof rawItem.content === "string" ? rawItem.content.slice(0, kind === "note" ? MAX_TEXT_CHARS : MAX_SNAPSHOT_CHARS) : "";
        const note = typeof rawItem.note === "string" ? rawItem.note.slice(0, MAX_NOTE_CHARS) : "";
        const tags = normalizeTags(Array.isArray(rawItem.tags) ? rawItem.tags.filter((tag: unknown) => typeof tag === "string").slice(0, MAX_TAGS) : []);
        if (draft.items.length >= MAX_ITEMS) { skipped++; continue; }
        let id = typeof rawItem.id === "string" && rawItem.id.trim() ? rawItem.id.trim() : this.options.makeId();
        if (existingIds.has(id)) { skipped++; continue; }
        existingIds.add(id);
        const nowIsoValue = nowIso;
        const item: PocketItem = {
          id,
          kind,
          url,
          title: rawTitle,
          note,
          tags,
          summary: typeof rawItem.summary === "string" && rawItem.summary.trim() ? rawItem.summary.trim().slice(0, 320) : summaryFromText(content || note),
          content,
          snapshotStatus: kind === "note" ? "none" : (rawItem.snapshotStatus === "fetched" ? "fetched" : "failed"),
          snapshotError: kind === "note" ? null : (typeof rawItem.snapshotError === "string" ? rawItem.snapshotError.slice(0, 300) : null),
          fetchedAt: typeof rawItem.fetchedAt === "string" ? rawItem.fetchedAt : null,
          favorite: rawItem.favorite === true,
          read: rawItem.read === true,
          createdAt: typeof rawItem.createdAt === "string" ? rawItem.createdAt : nowIsoValue,
          updatedAt: typeof rawItem.updatedAt === "string" ? rawItem.updatedAt : nowIsoValue,
        };
        draft.items.push(item);
        if (url) existingUrls.add(url);
        added++;
      }
      return draft.items.length;
    });
    return { added, skipped, total };
  }
}