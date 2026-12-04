import parseJson5 from "json5/lib/parse.js";
import type { MediaAsset, VideoInfo } from "../models";

export const XHS_REFERER = "https://www.xiaohongshu.com/";
const SHORT_HOSTS = new Set(["xhslink.com", "www.xhslink.com", "xhslink.cn", "www.xhslink.cn"]);
const REDNOTE_HOSTS = new Set(["rednote.com", "www.rednote.com"]);
const NOTE_HOSTS = new Set([
  "xiaohongshu.com", "www.xiaohongshu.com", "m.xiaohongshu.com", ...REDNOTE_HOSTS,
]);
const NOTE_PATH = /^\/(?:explore|discovery\/item|user\/profile\/[0-9a-f]{24})\/([0-9a-f]{24})\/?$/i;
const MEDIA_DOMAINS = ["xhscdn.com", "xhsimg.com"];
const SHORT_UNAVAILABLE = "小红书分享链接未跳转到支持的笔记页，请在 App 内打开原链接确认";
const RESTRICTED = "小红书限制了此笔记的网页访问，请在小红书 App 内打开原笔记";
const RATE_LIMITED = "小红书暂时限制了请求频率，请稍后再试";
const PAGE_LIMIT = 5 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 12000;

type NoteCookies = { xhs?: string; rednote?: string };

function webUrl(value: string, base?: string): URL | null {
  try {
    const url = new URL(value, base);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.port) return url;
  } catch {
    // A page can contain malformed links.
  }
  return null;
}

export function isXiaohongshuPageUrl(value: string): boolean {
  const url = webUrl(value);
  return !!url && (SHORT_HOSTS.has(url.hostname) || NOTE_HOSTS.has(url.hostname));
}

export function isXiaohongshuMediaUrl(value: string): boolean {
  const host = webUrl(value)?.hostname;
  return !!host && MEDIA_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function canFetch(url: URL): boolean {
  if (SHORT_HOSTS.has(url.hostname)) return /^\/(?:[a-z]\/)?[a-zA-Z0-9_-]+\/?$/.test(url.pathname);
  return NOTE_HOSTS.has(url.hostname) && NOTE_PATH.test(url.pathname);
}

function cookieName(url: URL): string {
  return REDNOTE_HOSTS.has(url.hostname) ? "REDNOTE_COOKIE" : "XHS_COOKIE";
}

function sessionStatus(url: URL, cookieSent: boolean): string {
  return `本次${cookieSent ? "已" : "未"}发送 ${cookieName(url)}`;
}

function accessError(url: URL, cookieSent: boolean, status = 0): string | null {
  if (!NOTE_HOSTS.has(url.hostname)) return null;
  if (status === 403 || /^\/(?:captcha|verify)(?:\/|$)/.test(url.pathname)
    || /^\/website-login\/(?:captcha|verify)(?:\/|$)/.test(url.pathname)
    || url.pathname.startsWith("/404/sec_")) {
    return `${RESTRICTED}（${sessionStatus(url, cookieSent)}）`;
  }
  if (status === 401 || /^\/(?:login|website-login)(?:\/|$)/.test(url.pathname)) {
    const platform = REDNOTE_HOSTS.has(url.hostname) ? "RedNote" : "小红书";
    const next = cookieSent ? "请确认该网页登录会话仍有效" : `请检查当前部署的 ${cookieName(url)} 配置`;
    return `${platform}要求登录（${sessionStatus(url, cookieSent)}），${next}`;
  }
  if (status === 429) return RATE_LIMITED;
  return null;
}

function unsupportedRedirect(from: URL, target: URL | null, stage: string, cookieSent: boolean): Error {
  const knownHost = target && (NOTE_HOSTS.has(target.hostname) || SHORT_HOSTS.has(target.hostname));
  // Keep redirect queries, note IDs, and credentials out of errors and logs.
  const path = target?.pathname.match(/^\/(?:404|[a-z][a-z-]{0,30})(?=\/|$)/)?.[0];
  const destination = knownHost ? `${target.hostname}${path ?? "/"}` : "未支持的目标";
  return new Error(`小红书${stage}跳转到非笔记地址 ${destination}（${sessionStatus(from, cookieSent)}）`);
}

function transportError(url: URL, cookieSent: boolean, stage: "fetch" | "read", timedOut: boolean): Error {
  const destination = SHORT_HOSTS.has(url.hostname) ? "短链" : "笔记页";
  const reason = timedOut ? "超时" : "失败";
  console.warn("[XHS] 请求异常", { host: url.hostname, stage, timedOut, cookieSent });
  const action = stage === "fetch" ? "连接" : "读取";
  return new Error(`小红书${destination}${action}${reason}（${sessionStatus(url, cookieSent)}），请稍后重试`);
}

async function fetchNote(initial: string, cookies: NoteCookies): Promise<{ url: string; html: string; cookieSent: boolean }> {
  let url = webUrl(initial);
  let retriesRemaining = 1;
  for (let hop = 0; url && canFetch(url) && hop <= 5;) {
    const requestUrl = url;
    const headers = new Headers();
    if (NOTE_PATH.test(requestUrl.pathname)) {
      const cookie = requestUrl.origin === "https://www.xiaohongshu.com" ? cookies.xhs
        : requestUrl.origin === "https://www.rednote.com" ? cookies.rednote : undefined;
      if (cookie) {
        if (/[^\x20-\x7e]/.test(cookie)) throw new Error(`${cookieName(requestUrl)} 格式无效`);
        headers.set("Cookie", cookie);
        headers.set("Cache-Control", "no-store");
      }
    }
    const cookieSent = headers.has("Cookie");
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(requestUrl.href, { headers, redirect: "manual", signal });
    } catch {
      if (retriesRemaining > 0) {
        retriesRemaining -= 1;
        continue;
      }
      throw transportError(requestUrl, cookieSent, "fetch", signal.aborted);
    }
    if (response.ok && response.body && NOTE_HOSTS.has(requestUrl.hostname)) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let html = "";
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read().catch(() => {
          throw transportError(requestUrl, cookieSent, "read", signal.aborted);
        });
        if (done) return { url: requestUrl.href, html: html + decoder.decode(), cookieSent };
        size += value.byteLength;
        if (size > PAGE_LIMIT) {
          await reader.cancel().catch(() => {});
          throw new Error("小红书笔记页面过大，请重新复制分享链接");
        }
        html += decoder.decode(value, { stream: true });
      }
    }
    const location = response.headers.get("Location");
    await response.body?.cancel().catch(() => {});
    const error = accessError(requestUrl, cookieSent, response.status);
    if (error) throw new Error(error);
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      if (NOTE_HOSTS.has(requestUrl.hostname)) {
        throw new Error(`小红书笔记页返回 HTTP ${response.status}（${sessionStatus(requestUrl, cookieSent)}）`);
      }
      throw new Error(`小红书短链返回 HTTP ${response.status}，未提供笔记跳转地址`);
    }
    url = webUrl(location, requestUrl.href);
    const redirectError = url && accessError(url, url.origin === requestUrl.origin && cookieSent);
    if (redirectError) throw new Error(redirectError);
    if (!url || !canFetch(url)) {
      throw unsupportedRedirect(requestUrl, url, SHORT_HOSTS.has(requestUrl.hostname) ? "短链" : "笔记页", cookieSent);
    }
    hop += 1;
  }
  throw new Error(SHORT_UNAVAILABLE);
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function mediaUrl(value: unknown, page: string): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const url = webUrl(value, page);
  if (!url || !isXiaohongshuMediaUrl(url.href)) return null;
  url.protocol = "https:";
  return url.href;
}

function imageUrl(image: Record<string, unknown>, page: string): string | null {
  const candidates = [image.urlDefault, image.urlPre, image.url, ...array(image.infoList).map((item) => object(item).url)];
  for (const candidate of candidates) {
    const url = mediaUrl(candidate, page);
    if (url) return url;
  }
  return null;
}

function streamUrl(value: unknown, page: string): { url: string; duration: number | null; height: number | null } | null {
  const groups = object(value);
  const codecs = ["h264", ...Object.keys(groups).filter((codec) => codec !== "h264")];
  for (const codec of codecs) {
    for (const record of array(groups[codec])) {
      const item = object(record);
      for (const candidate of [item.masterUrl, ...array(item.backupUrls)]) {
        const url = mediaUrl(candidate, page);
        if (!url) continue;
        return {
          url,
          duration: typeof item.duration === "number" && item.duration > 0 ? item.duration / 1000 : null,
          height: typeof item.height === "number" && item.height > 0 ? item.height : null,
        };
      }
    }
  }
  return null;
}

function imageFilename(url: string, index: string): string {
  const ext = new URL(url).pathname.match(/(?:\.|!|_)(jpeg|jpg|png|webp|gif|avif)(?:[_!]|$)/i)?.[1];
  return `图片_${index}${ext ? "." + ext.toLowerCase() : ""}`;
}

function readObject(source: string): string {
  // Ignore braces inside quoted text or comments. Only the assigned object is data.
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[{}]|\b(?:undefined|void\s+0)\b(?!\s*:)/g;
  const pieces: string[] = [];
  let depth = 0;
  let from = 0;
  for (const match of source.matchAll(tokens)) {
    const token = match[0];
    if (token === "{") depth += 1;
    else if (token === "}") {
      depth -= 1;
      if (depth === 0) {
        pieces.push(source.slice(from, match.index + 1));
        return pieces.join("");
      }
    } else if (token === "undefined" || token.startsWith("void")) {
      pieces.push(source.slice(from, match.index), "null");
      from = match.index + token.length;
    }
  }
  throw new Error("小红书笔记页返回的数据对象不完整");
}

function inlineNoteState(html: string): string | null {
  const assignment = /<script\b[^>]*>\s*window\.(?:__INITIAL_STATE__|INITIAL_STATE)\s*=\s*(?=\{)/i.exec(html);
  if (!assignment) return null;
  const start = assignment.index + assignment[0].length;
  const closeScript = /<\/script\s*>/gi;
  closeScript.lastIndex = start;
  return readObject(html.slice(start, closeScript.exec(html)?.index));
}

function objectField(source: string, name: string): string | null {
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[{}\[\]]|[\w$]+/g;
  let depth = 0;
  for (const match of source.matchAll(tokens)) {
    const token = match[0];
    if (token === "{" || token === "[") depth += 1;
    else if (token === "}" || token === "]") depth -= 1;
    else if (depth === 1 && (token === name || token === `"${name}"` || token === `'${name}'`)) {
      const tail = source.slice(match.index + token.length);
      const separator = /^\s*:\s*(?=\{)/.exec(tail);
      if (separator) return readObject(tail.slice(separator[0].length));
    }
  }
  return null;
}

function parseStateObject(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return parseJson5<unknown>(source);
  }
}

function noteFromState(source: string, id: string): Record<string, unknown> {
  try {
    const state = object(parseStateObject(source));
    const details = object(object(state.note).noteDetailMap);
    return object(object(details[id]).note);
  } catch (error) {
    // Page-wide values can contain JavaScript expressions unrelated to the requested note.
    // Locate its exact object directly, then decode that object as data.
    let selected: string | null = source;
    let failure = error;
    try {
      for (const field of ["note", "noteDetailMap", id, "note"]) {
        selected = selected && objectField(selected, field);
        if (!selected) break;
      }
      if (selected) return object(parseStateObject(selected));
    } catch (selectedError) {
      failure = selectedError;
    }
    const position = failure instanceof Error ? /\bat (\d+:\d+)$/.exec(failure.message)?.[1] : undefined;
    const scope = selected ? "笔记对象" : "页面数据";
    throw new Error(`暂时无法读取小红书笔记数据（${scope}${position ? ` ${position}` : ""}）`);
  }
}

export function parseXiaohongshuNote(html: string, page: string, cookieSent = false): VideoInfo {
  const pageUrl = new URL(page);
  const id = NOTE_PATH.exec(pageUrl.pathname)?.[1];
  if (!id) throw new Error(SHORT_UNAVAILABLE);
  const source = inlineNoteState(html);
  if (!source) throw new Error(`小红书笔记页没有返回可解析的数据（${sessionStatus(pageUrl, cookieSent)}）`);
  const note = noteFromState(source, id);
  if (Object.keys(note).length === 0) {
    throw new Error(`小红书页面未包含此笔记的内容（${sessionStatus(pageUrl, cookieSent)}）`);
  }
  const title = [note.title, note.desc].find((value): value is string => typeof value === "string" && value.trim().length > 0);
  const name = object(note.user).nickname;
  const images = array(note.imageList).map(object);
  const thumbnail = images.map((image) => imageUrl(image, page)).find((url) => url !== null) ?? null;
  const common = {
    id, title: title?.trim().slice(0, 200) || "小红书笔记",
    uploader: typeof name === "string" ? name : null,
    thumbnail, webpage_url: page,
  };

  const video = object(note.video);
  if (note.type === "video" || Object.keys(video).length > 0) {
    const stream = streamUrl(object(video.media).stream, page);
    if (!stream) throw new Error("小红书公开页面未提供此笔记的视频地址，请重新复制分享链接");
    return {
      ...common, media_type: "video", assets: [],
      download_url: stream.url, duration: stream.duration,
      formats: [{ id: "default", label: "MP4", ext: "mp4", height: stream.height, filesize: null, has_audio: true }],
    };
  }

  const assets: MediaAsset[] = [];
  images.forEach((image, offset) => {
    const url = imageUrl(image, page);
    if (!url) return;
    const index = String(offset + 1).padStart(2, "0");
    assets.push({ kind: "image", url, filename: imageFilename(url, index) });
    const live = image.livePhoto ? streamUrl(image.stream, page) : null;
    if (live) assets.push({ kind: "video", url: live.url, filename: `实况_${index}.mp4` });
  });
  if (!assets.length) throw new Error("小红书公开页面未提供此笔记的媒体文件，请重新复制分享链接");
  return {
    ...common, media_type: "gallery", duration: null, assets,
    formats: [{ id: "gallery", label: "图文合集 · ZIP", ext: "zip", height: null, filesize: null, has_audio: false }],
  };
}

export async function extractXiaohongshu(url: string, cookies: NoteCookies = {}): Promise<VideoInfo> {
  const initial = webUrl(url);
  if (!initial || !canFetch(initial)) throw new Error("请粘贴小红书公开笔记的分享短链或笔记链接");
  const page = await fetchNote(url, cookies);
  return parseXiaohongshuNote(page.html, page.url, page.cookieSent);
}
