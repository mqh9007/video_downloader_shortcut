/**
 * ReelFetch 快捷指令解析 Worker
 * 接口：POST /api/v1/shortcut/parse，GET /api/media/download（可选代理下载）。
 *
 * 适配原项目 backend/app/main.py 的 shortcut_parse + media_download。
 */

import { extractUrl, validatePublicUrl, HTTPError } from "./security";
import type {
  PublicParseResponse,
  PublicDownloadItem,
  VideoInfo,
} from "./models";
import { DouyinWebDetailUnavailable, extractDouyin } from "./platforms/douyin";
import { extractBilibili } from "./platforms/bilibili";
import { extractKuaishou, isKuaishouMediaUrl, isKuaishouPageUrl } from "./platforms/kuaishou";
import { extractXiaohongshu, isXiaohongshuMediaUrl, isXiaohongshuPageUrl, XHS_REFERER } from "./platforms/xiaohongshu";

export interface Env {
  PUBLIC_BASE_URL?: string;
  PUBLIC_API_KEY?: string;
  DOUYIN_COOKIE?: string;
  XHS_COOKIE?: string;
  XHS_COOKIE_API_KEY?: string;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-API-Key, X-XHS-API-Key",
};

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS_HEADERS, ...extraHeaders },
  });
}

function errorResponse(status: number, message: string): Response {
  return json(
    {
      success: false,
      code: status,
      message,
      notification: message,
      error: message,
      source_url: null,
      media: null,
      downloads: [],
      downloads_referer: null,
      task_endpoint: null,
    } satisfies PublicParseResponse,
    status,
  );
}

function douyinUrl(url: string): boolean {
  return /douyin\.com$/i.test(new URL(url).hostname) || new URL(url).hostname.endsWith(".douyin.com");
}

function bilibiliUrl(url: string): boolean {
  const h = new URL(url).hostname.toLowerCase();
  return h === "bilibili.com" || h.endsWith(".bilibili.com") || h === "b23.tv" || h.endsWith(".b23.tv");
}

async function handleShortcutParse(request: Request, env: Env): Promise<Response> {
  // API Key 校验
  const expectedKey = env.PUBLIC_API_KEY;
  console.log("[Auth] PUBLIC_API_KEY configured:", expectedKey ? `yes(len=${expectedKey.length})` : "no");
  if (expectedKey) {
    const provided = request.headers.get("X-API-Key");
    console.log("[Auth] X-API-Key header:", provided ? `present(len=${provided.length})` : "missing");
    if (provided !== expectedKey) {
      return errorResponse(401, "API Key 无效或缺失");
    }
  }

  // 1) 先取原始 body，便于 fallback
  const rawBody = await request.text();
  let shareText: string | null = null;

  // 2) 尝试标准 JSON 解析
  try {
    const parsed = JSON.parse(rawBody) as { text?: string };
    if (parsed && typeof parsed.text === "string" && parsed.text.trim().length > 0) {
      shareText = parsed.text;
    }
  } catch {
    // 非 JSON 请求在下方使用同一套分享链接提取规则。
  }

  // 3) 没有 text 字段时，尝试直接解析原始文本。
  if (!shareText) {
    try {
      shareText = extractUrl(rawBody);
    } catch (exc) {
      if (!(exc instanceof HTTPError)) throw exc;
    }
  }

  if (!shareText || shareText.trim().length === 0) {
    return errorResponse(400, "请求体需要是 JSON（字段 text），或包含至少一个 http/https 链接");
  }

  // SSRF + 平台识别
  let validatedUrl: string;
  try {
    validatedUrl = await validatePublicUrl(shareText);
  } catch (exc) {
    if (exc instanceof HTTPError) return errorResponse(exc.status, exc.message);
    throw exc;
  }

  // 分平台抓取
  let media: VideoInfo;
  let cookieValid: boolean | undefined;
  let cookieDiagnosis: string | undefined;
  let cookieConfigured: boolean | undefined;
  let xhsSessionUsed = false;
  try {
    if (douyinUrl(validatedUrl)) {
      const cookie = env.DOUYIN_COOKIE ?? "";
      cookieConfigured = cookie.length > 0;
      const dr = await extractDouyin(validatedUrl, cookie);
      media = dr.info;
      cookieValid = dr.cookieValid;
      cookieDiagnosis = dr.diagnosis;
    } else if (bilibiliUrl(validatedUrl)) {
      media = await extractBilibili(validatedUrl);
    } else if (isKuaishouPageUrl(validatedUrl)) {
      media = await extractKuaishou(validatedUrl);
    } else if (isXiaohongshuPageUrl(validatedUrl)) {
      const privateKey = env.XHS_COOKIE_API_KEY;
      const provided = request.headers.get("X-XHS-API-Key");
      if (provided && (!privateKey || provided !== privateKey)) {
        return errorResponse(401, "小红书私用 API Key 无效");
      }
      const cookie = privateKey && provided === privateKey ? env.XHS_COOKIE?.trim() : undefined;
      xhsSessionUsed = Boolean(cookie);
      media = await extractXiaohongshu(validatedUrl, cookie);
    } else {
      const message = "目前支持抖音、Bilibili、快手和小红书的分享链接";
      return json(
        {
          success: false,
          code: 101,
          message,
          notification: message,
          error: message,
          source_url: validatedUrl,
          media: null,
          downloads: [],
          downloads_referer: null,
          task_endpoint: null,
        } satisfies PublicParseResponse,
        400,
      );
    }
  } catch (exc) {
    const msg = exc instanceof Error ? exc.message : "解析失败，请稍后重试";
    // 区分网页无详情、Cookie 问题和明确的作品访问限制。
    let code = 200;
    if (exc instanceof DouyinWebDetailUnavailable) {
      code = 203;
    } else if (/Cookie/.test(msg)) {
      code = 201;
    } else if (/已删除|私密|被限制访问/.test(msg)) {
      code = 202;
    }
    return json({
      success: false,
      code,
      message: msg,
      notification: msg,
      error: msg,
      source_url: validatedUrl,
      media: null,
      downloads: [],
      downloads_referer: null,
      task_endpoint: null,
    } satisfies PublicParseResponse);
  }

  // 组装 downloads 列表
  // 默认直接返回 CDN 原始链接，由快捷指令在下载时带 Referer 头。
  // 如果希望视频流经 Worker 代理（比如某些 CDN 校验更严格），把 PROXY_DOWNLOADS 设为 "true"。
  const proxyDownloads = (env as any).PROXY_DOWNLOADS === "true";
  const baseUrl = (env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  let downloadsReferer = "https://www.bilibili.com/";
  if (douyinUrl(validatedUrl)) {
    downloadsReferer = "https://www.douyin.com/";
  } else if (isKuaishouPageUrl(validatedUrl)) {
    downloadsReferer = "https://www.kuaishou.com/";
  } else if (isXiaohongshuPageUrl(validatedUrl)) {
    downloadsReferer = XHS_REFERER;
  }
  const downloads: PublicDownloadItem[] = [];
  if (media.download_url) {
    downloads.push({
      kind: "video",
      filename: media.title || "视频",
      url: proxyDownloads
        ? `${baseUrl}/api/media/download?url=${encodeURIComponent(media.download_url)}&filename=${encodeURIComponent(media.title || "视频")}`
        : media.download_url,
    });
  }
  for (const asset of media.assets) {
    downloads.push({
      kind: asset.kind,
      filename: asset.filename,
      url: proxyDownloads
        ? `${baseUrl}/api/media/download?url=${encodeURIComponent(asset.url)}&filename=${encodeURIComponent(asset.filename)}`
        : asset.url,
    });
  }

  if (downloads.length === 0) {
    const msg = "没有找到可直接保存到相册的媒体文件";
    return json({
      success: false,
      code: 200,
      message: msg,
      notification: buildNotification(msg, cookieValid),
      error: msg,
      source_url: validatedUrl,
      media,
      downloads: [],
      downloads_referer: null,
      task_endpoint: baseUrl ? `${baseUrl}/api/tasks` : null,
    } satisfies PublicParseResponse);
  }

  // 根据 cookie 状态决定 code
  let code = 0;
  if (cookieConfigured === false) {
    code = 1;
  } else if (cookieValid === false) {
    code = cookieDiagnosis ? 3 : 2;
  }

  const summary = downloadSummary(downloads);
  return json({
    success: true,
    code,
    message: buildMessage(summary, cookieValid, cookieDiagnosis, cookieConfigured),
    notification: buildNotification(summary, cookieValid, cookieDiagnosis, cookieConfigured),
    source_url: validatedUrl,
    media,
    downloads,
    downloads_referer: downloadsReferer,
    task_endpoint: baseUrl ? `${baseUrl}/api/tasks` : null,
  } satisfies PublicParseResponse, 200, xhsSessionUsed ? { "Cache-Control": "private, no-store" } : {});
}

function buildMessage(summary: string, cookieValid?: boolean, diagnosis?: string, cookieConfigured?: boolean): string {
  if (cookieConfigured === false) {
    return `${summary}（未配置抖音 Cookie，仅获取到低画质。设置 DOUYIN_COOKIE 环境变量可获取高清）`;
  }
  if (cookieValid === false) {
    const extra = diagnosis ? ` [${diagnosis}]` : "";
    return `${summary}（抖音 Cookie 已失效${extra}，请更新环境变量 DOUYIN_COOKIE）`;
  }
  return summary;
}

function buildNotification(summary: string, cookieValid?: boolean, diagnosis?: string, cookieConfigured?: boolean): string {
  if (cookieConfigured === false) {
    return `${summary} · 未配置抖音 Cookie（设置 DOUYIN_COOKIE 获取高清）`;
  }
  if (cookieValid === true) {
    return `${summary} · Cookie 有效`;
  }
  if (cookieValid === false) {
    const extra = diagnosis ? ` [${diagnosis}]` : "";
    return `${summary} · 抖音 Cookie 已失效${extra}，请更新环境变量 DOUYIN_COOKIE`;
  }
  return summary;
}

function downloadSummary(downloads: PublicDownloadItem[]): string {
  if (downloads.length === 0) return "没有找到可保存到相册的媒体文件";
  const imgs = downloads.filter((d) => d.kind === "image").length;
  const vids = downloads.filter((d) => d.kind === "video").length;
  const parts: string[] = [];
  if (vids) parts.push(`${vids}个视频`);
  if (imgs) parts.push(`${imgs}张图片`);
  return `解析成功，找到${parts.join("、")}`;
}

/**
 * 可选代理下载：把 CDN 的请求头伪装成浏览器，流式转发给 iPhone。
 * 这个端点是"视频流量走 Worker"的入口，按需启用。
 */
async function handleMediaDownload(request: Request, _env: Env): Promise<Response> {
  const urlObj = new URL(request.url);
  let targetUrl = urlObj.searchParams.get("url");
  const filename = urlObj.searchParams.get("filename") || "媒体文件";

  // 支持 GET 直链：/ipfs/VIDEO_URL 形式也能走
  if (!targetUrl) {
    const fallback = urlObj.pathname.replace(/^\/api\/media\/download\/?/, "");
    if (fallback && fallback !== "/") targetUrl = decodeURIComponent(fallback);
  }
  if (!targetUrl) {
    return errorResponse(400, "缺少 url 参数");
  }

  // SSRF 校验
  try {
    targetUrl = await validatePublicUrl(targetUrl);
  } catch (exc) {
    if (exc instanceof HTTPError) return errorResponse(exc.status, exc.message);
    throw exc;
  }

  let upstream: Response;
  try {
    let referer = "https://www.bilibili.com/";
    if (isXiaohongshuMediaUrl(targetUrl)) referer = XHS_REFERER;
    else if (isKuaishouMediaUrl(targetUrl)) referer = "https://www.kuaishou.com/";
    else if (douyinUrl(targetUrl)) referer = "https://www.douyin.com/";
    upstream = await fetch(targetUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/137.0.0.0 Safari/537.36",
        Referer: referer,
      },
    });
  } catch (exc) {
    return errorResponse(502, "媒体文件暂时无法下载");
  }

  const contentType = upstream.headers.get("Content-Type") || "application/octet-stream";
  const safeName = sanitizeFilename(filename, contentType);

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponentRfc5987(safeName)}`,
      "Cache-Control": "private, no-store",
      ...CORS_HEADERS,
    },
  });
}

function sanitizeFilename(name: string, contentType: string): string {
  let base = name.replace(/[\r\n]/g, "").slice(0, 180) || "媒体文件";
  if (!/\.\w+$/.test(base)) {
    const imageType = contentType.match(/^image\/(webp|png|gif|avif|heic)(?:;|$)/i)?.[1];
    base += contentType.startsWith("video/") ? ".mp4" : imageType ? `.${imageType.toLowerCase()}` : ".jpg";
  }
  return base;
}

function encodeURIComponentRfc5987(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // 健康检查
    if (url.pathname === "/api/health") {
      return json({ status: "ok" });
    }

    // 快捷指令专用解析接口
    if (url.pathname === "/api/v1/shortcut/parse" && request.method === "POST") {
      return handleShortcutParse(request, env);
    }

    // 可选代理下载
    if (
      (url.pathname === "/api/media/download" || url.pathname.startsWith("/api/media/download/")) &&
      request.method === "GET"
    ) {
      return handleMediaDownload(request, env);
    }

    return errorResponse(404, "接口不存在");
  },
};
