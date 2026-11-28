import type { MediaAsset, VideoInfo } from "../models";

export const XHS_REFERER = "https://www.xiaohongshu.com/";
const SHORT_HOSTS = new Set(["xhslink.com", "www.xhslink.com", "xhslink.cn", "www.xhslink.cn"]);
const NOTE_HOSTS = new Set(["xiaohongshu.com", "www.xiaohongshu.com", "m.xiaohongshu.com"]);
const NOTE_PATH = /^\/(?:explore|discovery\/item|user\/profile\/[0-9a-f]{24})\/([0-9a-f]{24})\/?$/i;
const MEDIA_DOMAINS = ["xhscdn.com", "xhsimg.com"];
const SHORT_UNAVAILABLE = "小红书分享链接未跳转到支持的笔记页，请在 App 内打开原链接确认";
const RESTRICTED = "小红书限制了此笔记的网页访问，请在小红书 App 内打开原笔记";
const RATE_LIMITED = "小红书暂时限制了请求频率，请稍后再试";
const PAGE_LIMIT = 5 * 1024 * 1024;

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

function sessionStatus(cookieSent: boolean): string {
  return cookieSent ? "本次已发送 XHS_COOKIE" : "本次未发送 XHS_COOKIE";
}

function accessError(url: URL, cookieSent: boolean, status = 0): string | null {
  if (!NOTE_HOSTS.has(url.hostname)) return null;
  if (status === 401 || /^\/login(?:\/|$)/.test(url.pathname)) {
    const next = cookieSent ? "请确认该网页登录会话仍有效" : "请检查当前部署的 XHS_COOKIE 配置";
    return `小红书要求登录（${sessionStatus(cookieSent)}），${next}`;
  }
  if (status === 403 || url.pathname.startsWith("/404/sec_")) return RESTRICTED;
  if (status === 429) return RATE_LIMITED;
  return null;
}

async function fetchNote(initial: string, cookie?: string): Promise<{ url: string; html: string; cookieSent: boolean }> {
  let url = webUrl(initial);
  for (let hop = 0; url && canFetch(url) && hop <= 5; hop++) {
    const headers = new Headers();
    if (cookie && url.origin === "https://www.xiaohongshu.com" && NOTE_PATH.test(url.pathname)) {
      headers.set("Cookie", cookie);
      headers.set("Cache-Control", "no-store");
    }
    const cookieSent = headers.has("Cookie");
    const response = await fetch(url.href, {
      headers, redirect: "manual", signal: AbortSignal.timeout(12000),
    });
    if (response.ok && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let html = "";
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return { url: url.href, html: html + decoder.decode(), cookieSent };
        size += value.byteLength;
        if (size > PAGE_LIMIT) {
          await reader.cancel();
          throw new Error("小红书笔记页面过大，请重新复制分享链接");
        }
        html += decoder.decode(value, { stream: true });
      }
    }
    const location = response.headers.get("Location");
    await response.body?.cancel();
    const error = accessError(url, cookieSent, response.status);
    if (error) throw new Error(error);
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      if (NOTE_HOSTS.has(url.hostname)) {
        throw new Error(`小红书笔记页返回 HTTP ${response.status}（${sessionStatus(cookieSent)}）`);
      }
      break;
    }
    url = webUrl(location, url.href);
    const redirectError = url && accessError(url, cookieSent);
    if (redirectError) throw new Error(redirectError);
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

export function parseXiaohongshuNote(html: string, page: string, cookieSent = false): VideoInfo {
  const id = NOTE_PATH.exec(new URL(page).pathname)?.[1];
  if (!id) throw new Error(SHORT_UNAVAILABLE);
  const match = html.match(/<script\b[^>]*>\s*window\.(?:__INITIAL_STATE__|INITIAL_STATE)\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script\s*>/i);
  if (!match) throw new Error(`小红书笔记页没有返回可解析的数据（${sessionStatus(cookieSent)}）`);
  let state: unknown;
  try {
    state = JSON.parse(match[1].replace(/"(?:[^"\\]|\\.)*"|\bundefined\b/g, (value) => value === "undefined" ? "null" : value));
  } catch {
    throw new Error("暂时无法读取小红书笔记数据，请稍后重试");
  }
  const details = object(object(object(state).note).noteDetailMap);
  const note = object(object(details[id]).note);
  if (Object.keys(note).length === 0) {
    throw new Error(`小红书页面未包含此笔记的内容（${sessionStatus(cookieSent)}）`);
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

export async function extractXiaohongshu(url: string, cookie?: string): Promise<VideoInfo> {
  const initial = webUrl(url);
  if (!initial || !canFetch(initial)) throw new Error("请粘贴小红书公开笔记的分享短链或笔记链接");
  if (cookie && /[^\x20-\x7e]/.test(cookie)) throw new Error("小红书 Cookie 格式无效");
  let page: Awaited<ReturnType<typeof fetchNote>>;
  try {
    page = await fetchNote(url, cookie);
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException) {
      throw new Error("解析服务暂时无法访问小红书，请稍后重试");
    }
    throw error;
  }
  return parseXiaohongshuNote(page.html, page.url, page.cookieSent);
}
