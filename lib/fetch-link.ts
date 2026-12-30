/*! 口袋 pocket · 抓取公开网页并提取正文快照。
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */

import { assertPublicUrl } from "./url.ts";
import { httpGetOnce } from "./http.ts";

const HIDDEN_RE = /[\u200B\u2060\uFEFF\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E007F}]/gu;
function stripHidden(value: string): string { return value.replace(HIDDEN_RE, ""); }
/** ASCII-only case-insensitive search that keeps indices identical to the original string (fast path: native lowercase). */
function indexOfAscii(haystack: string, needle: string, from = 0): number {
  const lower = haystack.toLowerCase();
  if (lower.length === haystack.length) return lower.indexOf(needle, from);
  const n = needle.length;
  const limit = haystack.length - n;
  for (let i = Math.max(0, from); i <= limit; i++) {
    let ok = true;
    for (let j = 0; j < n; j++) {
      let c = haystack.charCodeAt(i + j);
      if (c >= 65 && c <= 90) c += 32;
      if (c !== needle.charCodeAt(j)) { ok = false; break; }
    }
    if (ok) return i;
  }
  return -1;
}

export const MAX_SNAPSHOT_CHARS = 60_000;
const MAX_HTML_BYTES = 2_000_000;
const MAX_REDIRECTS = 4;
const FETCH_TIMEOUT_MS = 15_000;

export interface LinkSnapshot {
  finalUrl: string;
  statusCode: number;
  title: string;
  summary: string;
  content: string;
  contentType: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", middot: "·", bull: "•",
  ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", laquo: "«", raquo: "»",
  copy: "©", reg: "®", trade: "™", times: "×", divide: "÷", deg: "°",
  yen: "¥", euro: "€", pound: "£", cent: "¢", sect: "§", para: "¶",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, body: string) => {
    if (body[0] === "#") {
      const hex = body[1]?.toLowerCase() === "x";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return match; }
      }
      return match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

function tidyText(raw: string): string {
  return stripHidden(raw)
    .replace(/\r\n?/g, "\n")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const BLOCK_TAGS = new Set(["p", "div", "section", "article", "main", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "blockquote", "pre", "figure", "figcaption", "dd", "dt", "br"]);

/** Linear-time tag stripper: hostile input full of unclosed tags cannot trigger quadratic regex scans. */
function stripTags(fragment: string): string {
  let output = "";
  let cursor = 0;
  while (cursor < fragment.length) {
    const lt = fragment.indexOf("<", cursor);
    if (lt < 0) { output += fragment.slice(cursor); break; }
    output += fragment.slice(cursor, lt);
    const gt = fragment.indexOf(">", lt + 1);
    if (gt < 0) { output += fragment.slice(lt); break; }
    const raw = fragment.slice(lt + 1, gt).trim().toLowerCase();
    const match = /^\/?([a-z][a-z0-9]*)/.exec(raw);
    output += match && BLOCK_TAGS.has(match[1]) ? "\n" : " ";
    cursor = gt + 1;
  }
  return tidyText(decodeEntities(output));
}

function metaContent(html: string, names: string[]): string {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  let cursor = 0;
  while (cursor < html.length) {
    const start = indexOfAscii(html, "<meta", cursor);
    if (start < 0) break;
    const boundary = html[start + 5];
    if (boundary !== undefined && !/\s|\/|>/.test(boundary)) { cursor = start + 5; continue; }
    const end = html.indexOf(">", start + 5);
    if (end < 0) break;
    cursor = end + 1;
    if (end - start > 8192) continue; // absurdly long meta tag: skip without parsing
    const tag = html.slice(start, end + 1);
    const attrs: Record<string, string> = {};
    const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(tag))) attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
    const key = (attrs.property || attrs.name || "").toLowerCase();
    if (wanted.has(key) && attrs.content?.trim()) return tidyText(decodeEntities(attrs.content)).replace(/\n+/g, " ");
  }
  return "";
}

function stripComments(html: string): string {
  let cursor = 0;
  let output = "";
  for (;;) {
    const start = html.indexOf("<!--", cursor);
    if (start < 0) break;
    const end = html.indexOf("-->", start + 4);
    output += html.slice(cursor, start) + " ";
    if (end < 0) { cursor = html.length; break; }
    cursor = end + 3;
  }
  return output + html.slice(cursor);
}

function elementInner(html: string, tag: string): string {
  const start = indexOfAscii(html, `<${tag}`, 0);
  if (start < 0) return "";
  const boundary = html[start + tag.length + 1];
  if (boundary !== undefined && !/[\s>\/]/.test(boundary)) return "";
  const openEnd = html.indexOf(">", start + tag.length + 1);
  if (openEnd < 0) return "";
  const close = indexOfAscii(html, `</${tag}`, openEnd + 1);
  if (close < 0) return "";
  const closeEnd = html.indexOf(">", close + tag.length + 2);
  if (closeEnd < 0) return "";
  return html.slice(openEnd + 1, close);
}

const REMOVED_ELEMENTS = ["script", "style", "noscript", "template", "svg", "canvas", "iframe", "form", "button", "select", "textarea", "nav", "footer", "header", "aside"];

/** Linearly removes complete (and unclosed) pairs of noisy elements; avoids quadratic regex backtracking on hostile HTML. */
function stripRemovedElements(html: string): string {
  let text = html;
  for (const tag of REMOVED_ELEMENTS) {
    let cursor = 0;
    let output = "";
    for (;;) {
      const open = indexOfAscii(text, `<${tag}`, cursor);
      if (open < 0) break;
      const boundary = text[open + tag.length + 1];
      if (boundary !== undefined && !/[\s>\/]/.test(boundary)) {
        const next = open + tag.length + 1;
        output += text.slice(cursor, next);
        cursor = next;
        continue;
      }
      const openEnd = text.indexOf(">", open + tag.length + 1);
      if (openEnd < 0) { output += text.slice(cursor, open); cursor = text.length; break; }
      const close = indexOfAscii(text, `</${tag}`, openEnd + 1);
      if (close < 0) { output += text.slice(cursor, open); cursor = text.length; break; }
      const closeEnd = text.indexOf(">", close + tag.length + 2);
      if (closeEnd < 0) { output += text.slice(cursor, open); cursor = text.length; break; }
      output += text.slice(cursor, open) + " ";
      cursor = closeEnd + 1;
    }
    text = output + text.slice(cursor);
  }
  // Remove any remaining stray / self-closing tags of the same elements with a linear scan.
  let output = "";
  let cursor = 0;
  while (cursor < text.length) {
    const lt = text.indexOf("<", cursor);
    if (lt < 0) { output += text.slice(cursor); break; }
    output += text.slice(cursor, lt);
    const gt = text.indexOf(">", lt + 1);
    if (gt < 0) { output += text.slice(lt); break; }
    const raw = text.slice(lt + 1, gt).trim().toLowerCase().replace(/^\//, "");
    const name = /^([a-z][a-z0-9]*)/.exec(raw)?.[1] || "";
    if (!REMOVED_ELEMENTS.includes(name)) output += text.slice(lt, gt + 1);
    else output += " ";
    cursor = gt + 1;
  }
  return output;
}

export function extractHtml(html: string, finalUrl: string): { title: string; summary: string; content: string } {
  const withoutComments = stripComments(html);
  const title = metaContent(withoutComments, ["og:title", "twitter:title"])
    || tidyText(decodeEntities(elementInner(withoutComments, "title"))).replace(/\n+/g, " ")
    || tidyText(decodeEntities(elementInner(withoutComments, "h1"))).replace(/\n+/g, " ")
    || new URL(finalUrl).hostname;
  const description = metaContent(withoutComments, ["og:description", "twitter:description", "description"]);

  const article = elementInner(withoutComments, "article");
  const main = elementInner(withoutComments, "main");
  const body = elementInner(withoutComments, "body");
  const candidate = article && stripTags(article).length > 160 ? article
    : main && stripTags(main).length > 160 ? main
    : body || withoutComments;
  let content = stripTags(stripRemovedElements(candidate));
  content = content.replace(/\n{2,}/g, "\n").trim();
  if (content.length > MAX_SNAPSHOT_CHARS) content = content.slice(0, MAX_SNAPSHOT_CHARS).trimEnd() + "\n\n…（页面较长，快照已截断）";
  let summary = description;
  if (!summary) {
    const flat = content.replace(/\s+/g, " ").trim();
    summary = flat.length > 220 ? flat.slice(0, 220).trimEnd() + "…" : flat;
  } else if (summary.length > 320) {
    summary = summary.slice(0, 320).trimEnd() + "…";
  }
  return { title: title.slice(0, 200), summary: summary.slice(0, 320), content };
}

function charsetFrom(bytes: Uint8Array, contentType: string): string {
  const header = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1];
  if (header) return header;
  const head = Buffer.from(bytes.subarray(0, 4096)).toString("latin1");
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([^"'\s/>;]+)/i.exec(head)?.[1];
  return meta || "utf-8";
}

function decodeBytes(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}


/** Fetch a public HTML/text page. Redirects are followed manually and validated at every hop. */
export async function fetchLinkSnapshot(rawUrl: string, signal?: AbortSignal): Promise<LinkSnapshot> {
  let current = await assertPublicUrl(rawUrl);
  const deadline = Date.now() + FETCH_TIMEOUT_MS;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("网页抓取超时。");
    let response: Awaited<ReturnType<typeof httpGetOnce>>;
    try {
      response = await httpGetOnce(current.href, {
        signal,
        timeoutMs: remaining,
        maxBytes: MAX_HTML_BYTES,
        headers: {
          "User-Agent": "WhaleLifePocket/0.1 (+local bookmark snapshot)",
          "Accept": "text/html, application/xhtml+xml, text/plain;q=0.9, */*;q=0.1",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.7",
          "Accept-Encoding": "identity",
        },
      });
    } catch (error: any) {
      if (error?.code === "ETIMEDOUT") throw new Error("网页抓取超时。");
      if (error?.code === "ABORT_ERR" || signal?.aborted) throw new Error("抓取已取消。");
      if (error?.code === "ESSRF") throw new Error(error.message || "只能收藏公开网页，这个域名解析到了本机或局域网地址。");
      if (error?.code === "ELIMIT") throw new Error("网页内容太大，只保存了链接。");
      if (error?.code === "EENCODING") throw new Error(error.message || "网页压缩内容无法解码。");
      throw new Error("网页暂时无法连接。");
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = String(response.headers["location"] || "");
      if (!location) throw new Error(`网页返回 HTTP ${response.status}，但没有跳转地址。`);
      if (hop === MAX_REDIRECTS) throw new Error("网页跳转次数太多。");
      const next = new URL(location, current).href;
      current = await assertPublicUrl(next);
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`网页返回 HTTP ${response.status}。`);
    }

    const contentTypeHeader = String(response.headers["content-type"] || "");
    const contentType = contentTypeHeader.split(";")[0].trim().toLowerCase();
    const supported = !contentType || contentType === "text/html" || contentType === "application/xhtml+xml" || contentType === "text/plain" || contentType.startsWith("text/");
    if (!supported) {
      throw new Error(`暂不支持抓取 ${contentType} 类型的页面。`);
    }

    const bytes = response.body;
    const decoded = decodeBytes(bytes, charsetFrom(bytes, contentTypeHeader));
    const finalUrl = current.href;
    if (contentType === "text/plain") {
      let content = tidyText(decoded);
      if (content.length > MAX_SNAPSHOT_CHARS) content = content.slice(0, MAX_SNAPSHOT_CHARS).trimEnd() + "\n\n…（页面较长，快照已截断）";
      const flat = content.replace(/\s+/g, " ").trim();
      return {
        finalUrl,
        statusCode: response.status,
        title: new URL(finalUrl).hostname,
        summary: flat.length > 220 ? flat.slice(0, 220).trimEnd() + "…" : flat,
        content,
        contentType: contentType || "text/plain",
      };
    }

    const extracted = extractHtml(decoded, finalUrl);
    return {
      finalUrl,
      statusCode: response.status,
      ...extracted,
      contentType: contentType || "text/html",
    };
  }
  throw new Error("网页跳转次数太多。");
}