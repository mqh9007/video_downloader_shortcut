/**
 * 抖音解析模块：Detail API（a_bogus + Cookie） + 公开分享页 fallback。
 * 适配自 backend/app/douyin_fallback.py。
 */

import { signUrl } from "../a_bogus";
import { signWebQuery } from "../a_bogus/websign";
import type { MediaAsset, VideoInfo } from "../models";

const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36";

const WORK_ID_PATTERN = /(?:\/share)?\/(?:video|note|slides)\/(\d+)/;
const ROUTER_DATA_PATTERN = /<script>window\._ROUTER_DATA\s*=\s*(\{.*?\})<\/script>/s;

/** Detail API 签名被随机拒绝时的重试次数 */
const DETAIL_MAX_ATTEMPTS = 6;
const DETAIL_RETRY_DELAY_MS = 400;

class DouyinError extends Error {}

export class DouyinWebDetailUnavailable extends DouyinError {
  constructor(reason?: unknown) {
    super(reason === "story_25_filter"
      ? "这条限时日常未通过抖音网页接口提供下载，请在抖音 App 中查看。"
      : "抖音网页接口未提供可下载的作品数据。作品可能仍可在抖音 App 内观看。");
  }
}

function firstUrl(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const urls = (value as { url_list?: string[] }).url_list;
  return Array.isArray(urls) && urls.length > 0 ? urls[0] : null;
}

function imageUrl(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const urls = (value as { url_list?: string[] }).url_list;
  if (!Array.isArray(urls) || urls.length === 0) return null;
  const jpeg = [...urls].reverse().find((u) => u.includes(".jpeg") || u.includes(".jpg"));
  return jpeg ?? urls[0];
}

function looksLikeVideoUrl(url: string): boolean {
  const n = url.toLowerCase();
  return [".mp4", ".mov", "/play/", "/playwm/", "video_id=", "mime_type=video"].some((h) => n.includes(h));
}

function normalizeVideoUrl(url: string): string {
  return url.replace("/playwm/", "/play/");
}

function liveVideoUrl(value: unknown, inVideoContext = false): string | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of ["play_addr", "download_addr"]) {
      const u = firstUrl(obj[key]);
      if (u && looksLikeVideoUrl(u)) return normalizeVideoUrl(u);
    }
    const direct = firstUrl(value);
    if (direct && inVideoContext && looksLikeVideoUrl(direct)) return normalizeVideoUrl(direct);
    for (const [key, child] of Object.entries(obj)) {
      const keyCtx = inVideoContext || ["video", "video_info", "live_photo", "live_photo_video", "clip_video"].some((h) => key.toLowerCase().includes(h));
      const found = liveVideoUrl(child, keyCtx);
      if (found) return found;
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = liveVideoUrl(item, inVideoContext);
      if (found) return found;
    }
  }
  if (typeof value === "string" && inVideoContext && looksLikeVideoUrl(value)) {
    return normalizeVideoUrl(value);
  }
  return null;
}

function itemImages(item: Record<string, unknown>): unknown[] | null {
  const images = item["images"];
  if (Array.isArray(images) && images.length > 0) return images;
  const postInfo = item["image_post_info"];
  if (typeof postInfo === "object" && postInfo !== null) {
    const inner = (postInfo as { images?: unknown[] }).images;
    if (Array.isArray(inner) && inner.length > 0) return inner;
  }
  return null;
}

function galleryVideoUrl(item: Record<string, unknown>): string | null {
  const video = item["video"];
  if (typeof video !== "object" || video === null) return null;
  const v = video as Record<string, unknown>;
  const duration = v["duration"];
  if (typeof duration !== "number" || duration <= 0) return null;
  return liveVideoUrl(video, true);
}

function extractVideoDownload(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const bitRates = (value as { bit_rate?: unknown[] }).bit_rate;
  if (Array.isArray(bitRates) && bitRates.length > 0) {
    const candidates: [number, number, string][] = [];
    for (const br of bitRates) {
      if (typeof br !== "object" || br === null) continue;
      const b = br as Record<string, unknown>;
      const u = firstUrl(b["play_addr"]);
      if (!u) continue;
      candidates.push([Number(b["bit_rate"]) || 0, Number(b["FPS"]) || 0, u]);
    }
    if (candidates.length > 0) {
      return normalizeVideoUrl(candidates.reduce((a, b) => (b[0] > a[0] ? b : a))[2]);
    }
  }
  return liveVideoUrl(value, true);
}

/** 从 Cookie 串里取出指定字段的值。 */
function cookieValue(cookie: string, name: string): string {
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return "";
}

function detailApiUrl(awemeId: string, uifid: string): string {
  const params: Record<string, string> = {
    device_platform: "webapp",
    aid: "6383",
    channel: "channel_pc_web",
    aweme_id: awemeId,
    update_version_code: "170400",
    pc_client_type: "1",
    pc_libra_divert: "Windows",
    support_h265: "1",
    support_dash: "1",
    version_code: "290100",
    version_name: "29.1.0",
    cookie_enabled: "true",
    screen_width: "1536",
    screen_height: "864",
    browser_language: "zh-CN",
    browser_platform: "Win32",
    browser_name: "Chrome",
    browser_version: "139.0.0.0",
    browser_online: "true",
    engine_name: "Blink",
    engine_version: "139.0.0.0",
    os_name: "Windows",
    os_version: "10",
    cpu_core_num: "16",
    device_memory: "8",
    platform: "PC",
    downlink: "10",
    effective_type: "4g",
    round_trip_time: "200",
    // uifid 必填：2026-06 起抖音 ArgusSecurityPlugin 会拒绝空 uifid 的请求
    // （返回 403 "Blocked by ArgusSecurityPlugin Uifid Not Found"），值取自 Cookie。
    uifid,
    msToken: "",
  };
  const qs = new URLSearchParams(params).toString();
  const aBogus = signUrl(qs, BROWSER_UA);
  const signedQuery = signWebQuery(`${qs}&a_bogus=${encodeURIComponent(aBogus)}`, uifid);
  return `https://www.douyin.com/aweme/v1/web/aweme/detail/?${signedQuery}`;
}

function extractDetailAssets(item: Record<string, unknown>): MediaAsset[] {
  const images = itemImages(item);
  if (!Array.isArray(images)) return [];
  const assets: MediaAsset[] = [];
  images.forEach((image, idx) => {
    if (typeof image !== "object" || image === null) return;
    const img = image as Record<string, unknown>;
    const iu = imageUrl(image);
    if (iu) assets.push({ url: iu, kind: "image", filename: `图片_${String(idx + 1).padStart(2, "0")}` });
    const vu = extractVideoDownload(img["video"]);
    if (vu) assets.push({ url: vu, kind: "video", filename: `实况_${String(idx + 1).padStart(2, "0")}` });
  });
  return assets;
}

interface DetailResult {
  info: VideoInfo | null;
  webDetailUnavailable?: boolean;
  /** cookie 是否有效：true=有效，false=无效/过期，undefined=未使用 cookie */
  cookieValid?: boolean;
  /** 诊断信息：cookie 无效时的原因 */
  diagnosis?: string;
}

/**
 * 请求 Detail API。a_bogus 每次带随机量，抖音的签名校验会随机拒绝一部分请求
 * （403 "Signature Not Found"），因此失败时重新签名重试。
 */
async function callDetailApi(
  awemeId: string,
  cookie: string,
  uifid: string,
): Promise<{ data?: any; blockedBy?: string }> {
  const headers: HeadersInit = {
    Accept: "*/*",
    "User-Agent": BROWSER_UA,
    Referer: "https://www.douyin.com/?recommend=1",
    Cookie: cookie,
  };
  let lastBlock = "";
  for (let attempt = 0; attempt < DETAIL_MAX_ATTEMPTS; attempt++) {
    let resp: Response;
    try {
      resp = await fetch(detailApiUrl(awemeId, uifid), { headers });
    } catch (e) {
      lastBlock = `fetch failed: ${e instanceof Error ? e.message : String(e)}`;
      continue;
    }
    if (resp.ok) {
      try {
        return { data: await resp.json() };
      } catch {
        return { blockedBy: "响应不是合法 JSON" };
      }
    }
    // 403 正文里带阻断原因，抓出来用于诊断
    lastBlock = `HTTP ${resp.status}`;
    try {
      const body = (await resp.text()).trim();
      if (body) lastBlock = `HTTP ${resp.status}: ${body.slice(0, 120)}`;
    } catch {
      // 忽略
    }
    // 只有签名类阻断值得重试；uifid 缺失/登录失效重试也没用
    if (!/Signature Not Found/i.test(lastBlock)) break;
    await new Promise((r) => setTimeout(r, DETAIL_RETRY_DELAY_MS));
  }
  return { blockedBy: lastBlock };
}

async function fetchDetail(
  awemeId: string,
  sourceUrl: string,
  cookie: string,
): Promise<DetailResult> {
  if (!cookie) return { info: null };

  const uifid = cookieValue(cookie, "UIFID") || cookieValue(cookie, "UIFID_TEMP");
  if (!uifid) {
    return {
      info: null,
      cookieValid: false,
      diagnosis: "Cookie 缺少 UIFID 字段，抖音会直接拒绝请求，请重新导出完整 Cookie",
    };
  }

  const { data, blockedBy } = await callDetailApi(awemeId, cookie, uifid);
  if (!data) {
    console.log("[Douyin] Detail API blocked:", blockedBy);
    return { info: null, cookieValid: false, diagnosis: blockedBy };
  }

  // 检测 cookie 是否有效：
  // - data.status_code !== 0 通常是登录失效
  // - data.aweme_detail 为空表示未返回数据（cookie 失效常见表现）
  const statusOk = data?.status_code === 0;
  const hasDetail = data && typeof data.aweme_detail === "object" && data.aweme_detail !== null;
  const cookieValid = statusOk && hasDetail;

  if (!cookieValid) {
    // 网页没有返回详情，不能据此判断 App 可见性或 Cookie 是否失效。
    if (statusOk) {
      const reason = data?.filter_detail?.filter_reason;
      console.log("[Douyin] Web detail missing; filter reason:", reason);
      if (data?.filter_detail != null) throw new DouyinWebDetailUnavailable(reason);
      return { info: null, webDetailUnavailable: true };
    }
    const reason = `status_code=${data?.status_code ?? "?"} msg=${data?.desc ?? "?"}`;
    console.log("[Douyin] Detail API response:", JSON.stringify({
      status_code: data?.status_code,
      desc: data?.desc,
      hasDetail,
      cookieLen: cookie.length,
    }));
    return { info: null, cookieValid: false, diagnosis: reason };
  }

  const item = data.aweme_detail;

  // 1) 图文/实况：只要 images 数组存在且非空，就按 gallery 返回（不管有没有实况视频）
  const images = itemImages(item);
  if (Array.isArray(images) && images.length > 0) {
    const assets = extractDetailAssets(item);
    const firstImage = assets.find((a) => a.kind === "image")?.url ?? null;
    return {
      info: {
        id: String(item.aweme_id ?? awemeId),
        title: item.desc || "抖音图文作品",
        uploader: item.author?.nickname ?? null,
        duration: null,
        thumbnail: firstImage,
        webpage_url: sourceUrl,
        media_type: "gallery",
        assets,
        formats: [
          {
            id: "gallery",
            label: `图文合集 · ${assets.filter((a) => a.kind === "image").length} 张图片${assets.some((a) => a.kind === "video") ? ` · ${assets.filter((a) => a.kind === "video").length} 个实况视频` : ""}`,
            ext: "zip",
            height: null,
            filesize: null,
            has_audio: false,
          },
        ],
      },
      cookieValid: true,
    };
  }

  // 2) 普通视频：从 video 提取最高画质
  const video = item.video;
  if (typeof video === "object" && video !== null) {
    let downloadUrl: string | null = null;
    let height: number | null = null;
    let width: number | null = null;

    // 优先：bit_rate 数组（包含多画质，按 bit_rate 排序取最高）
    const bitRates = video.bit_rate;
    if (Array.isArray(bitRates) && bitRates.length > 0) {
      const candidates: { bitRate: number; url: string; h: number; w: number }[] = [];
      for (const br of bitRates) {
        if (typeof br !== "object" || br === null) continue;
        const playAddr = (br as any).play_addr;
        const urls = playAddr?.url_list;
        if (Array.isArray(urls) && urls.length > 0) {
          candidates.push({
            bitRate: Number((br as any).bit_rate) || 0,
            url: urls[0],
            h: Number(playAddr?.height) || 0,
            w: Number(playAddr?.width) || 0,
          });
        }
      }
      if (candidates.length > 0) {
        const best = candidates.reduce((a, b) => (b.bitRate > a.bitRate ? b : a));
        downloadUrl = normalizeVideoUrl(best.url);
        height = best.h || null;
        width = best.w || null;
      }
    }

    // 回退：download_addr（无水印下载地址）
    if (!downloadUrl) {
      const dlAddr = video.download_addr;
      if (dlAddr && Array.isArray(dlAddr.url_list) && dlAddr.url_list.length > 0) {
        downloadUrl = normalizeVideoUrl(dlAddr.url_list[0]);
        height = Number(dlAddr.height) || null;
        width = Number(dlAddr.width) || null;
      }
    }

    // 再回退：play_addr（默认画质）
    if (!downloadUrl) {
      const playAddr = video.play_addr;
      if (playAddr && Array.isArray(playAddr.url_list) && playAddr.url_list.length > 0) {
        downloadUrl = normalizeVideoUrl(playAddr.url_list[playAddr.url_list.length - 1]);
        height = Number(playAddr.height) || null;
        width = Number(playAddr.width) || null;
      }
    }

    if (downloadUrl) {
      // 封面：优先 origin_cover（无水印），再 cover
      const originCover = video.origin_cover;
      const thumb = Array.isArray(originCover?.url_list) && originCover.url_list.length > 0
        ? originCover.url_list[originCover.url_list.length - 1]
        : null;
      const cover = video.cover;
      const thumb2 = Array.isArray(cover?.url_list) && cover.url_list.length > 0
        ? cover.url_list[cover.url_list.length - 1]
        : null;
      const thumbnail = thumb ?? thumb2;

      const durationMs = video.duration;
      const duration = typeof durationMs === "number" ? durationMs / 1000 : null;
      const quality = width && height ? `${width}×${height}` : "最佳画质";

      return {
        info: {
          id: String(item.aweme_id ?? awemeId),
          title: item.desc || "抖音视频",
          uploader: item.author?.nickname ?? null,
          duration,
          thumbnail,
          webpage_url: sourceUrl,
          download_url: downloadUrl,
          media_type: "video",
          assets: [],
          formats: [
            {
              id: "detail_hd",
              label: `${quality} · MP4 · 无水印高清`,
              ext: "mp4",
              height,
              filesize: null,
              has_audio: true,
            },
          ],
        },
        cookieValid: true,
      };
    }
  }

  return { info: null, cookieValid: true };
}

function parseRouterData(html: string, sourceUrl: string): VideoInfo {
  const match = ROUTER_DATA_PATTERN.exec(html);
  if (!match) throw new DouyinError("抖音公开分享页没有返回作品数据");
  let routerData: any;
  try {
    routerData = JSON.parse(match[1]);
  } catch {
    throw new DouyinError("无法解析公开分享页的 JSON 数据");
  }
  let item: any;
  try {
    const loaderData = routerData.loaderData;
    const pageData = Object.values(loaderData).find(
      (v) => typeof v === "object" && v !== null && "videoInfoRes" in (v as object),
    ) as any;
    item = pageData.videoInfoRes.item_list[0];
  } catch {
    // 2026 年起抖音移除了分享页的 SSR 作品数据（loaderData 里不再有 videoInfoRes），
    // 改为纯客户端渲染，因此这条免 Cookie 的兜底路径已经不可用。
    throw new DouyinError("抖音公开分享页已不再返回作品数据，必须依赖有效 Cookie");
  }

  const images = itemImages(item);
  if (Array.isArray(images) && images.length > 0) {
    const assets: MediaAsset[] = [];
    images.forEach((image: unknown, idx: number) => {
      if (typeof image !== "object" || image === null) return;
      const iu = imageUrl(image);
      if (iu) assets.push({ url: iu, kind: "image", filename: `图片_${String(idx + 1).padStart(2, "0")}` });
      const liveUrl = liveVideoUrl(image);
      if (liveUrl) assets.push({ url: liveUrl, kind: "video", filename: `实况_${String(idx + 1).padStart(2, "0")}` });
    });
    if (!assets.some((a) => a.kind === "video")) {
      const gv = galleryVideoUrl(item);
      if (gv) assets.push({ url: gv, kind: "video", filename: "实况_合集" });
    }
    if (assets.length === 0) throw new DouyinError("抖音图文分享页没有返回可下载的图片");
    const firstImage = assets.find((a) => a.kind === "image")?.url ?? null;
    return {
      id: String(item.aweme_id ?? ""),
      title: item.desc || "抖音图文作品",
      uploader: item.author?.nickname ?? null,
      duration: null,
      thumbnail: firstImage,
      webpage_url: sourceUrl,
      media_type: "gallery",
      assets,
      formats: [
        {
          id: "gallery",
          label: `图文合集 · ${images.length} 张图片${assets.some((a) => a.kind === "video") ? ` · ${assets.filter((a) => a.kind === "video").length} 个实况视频` : ""}`,
          ext: "zip",
          height: null,
          filesize: null,
          has_audio: false,
        },
      ],
    };
  }

  const video = item.video;
  if (typeof video !== "object" || video === null) {
    throw new DouyinError("抖音公开分享页没有返回可下载的视频数据");
  }
  let playUrl = firstUrl(video.play_addr);
  if (!playUrl) throw new DouyinError("抖音公开分享页没有返回可下载的视频地址");
  playUrl = normalizeVideoUrl(playUrl);
  const thumbnail = firstUrl(video.cover) || firstUrl(video.origin_cover);
  const durationMs = video.duration;
  const duration = typeof durationMs === "number" ? durationMs / 1000 : null;
  const height = typeof video.height === "number" ? video.height : null;
  const width = typeof video.width === "number" ? video.width : null;
  const quality = width && height ? `${width}×${height}` : "最佳画质";

  return {
    id: String(item.aweme_id ?? ""),
    title: item.desc || "抖音视频",
    uploader: item.author?.nickname ?? null,
    duration,
    thumbnail,
    webpage_url: sourceUrl,
    download_url: playUrl,
    media_type: "video",
    assets: [],
    formats: [
      {
        id: "",
        label: `${quality} · MP4 · 大小未知`,
        ext: "mp4",
        height,
        filesize: null,
        has_audio: true,
      },
    ],
  };
}

/** 解析抖音分享链接或短链，返回 VideoInfo + cookie 有效性。 */
export async function extractDouyin(
  url: string,
  cookie: string,
): Promise<{ info: VideoInfo; cookieValid?: boolean; diagnosis?: string }> {
  let finalUrl = url;
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": MOBILE_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
      redirect: "follow",
    });
    finalUrl = resp.url || url;
  } catch {
    // 忽略，用原始 url
  }
  const idMatch = WORK_ID_PATTERN.exec(finalUrl);
  if (!idMatch) throw new DouyinError("无法从抖音分享链接中识别作品 ID");
  const videoId = idMatch[1];

  // 优先走 detail API
  const detail = await fetchDetail(videoId, url, cookie);
  if (detail.info) return { info: detail.info, cookieValid: detail.cookieValid };

  // 记录 cookie 有效性 + 诊断信息（用于主流程通知）
  const cookieValid = detail.cookieValid;
  const diagnosis = detail.diagnosis;
  const shareError = (error: unknown) => detail.webDetailUnavailable
    ? new DouyinWebDetailUnavailable()
    : fallbackError(error, cookie, cookieValid, diagnosis);

  // fallback：公开分享页。注意抖音已移除分享页里的 SSR 作品数据，
  // 这条路径基本只会抛错；保留它是为了兼容抖音可能的回滚。
  const workTypeMatch = finalUrl.match(/\/(video|note|slides)\//);
  const workType = workTypeMatch?.[1] === "slides" ? "note" : workTypeMatch?.[1] ?? "video";
  const shareUrl = `https://www.iesdouyin.com/share/${workType}/${videoId}/`;
  let html: string;
  try {
    const resp = await fetch(shareUrl, { headers: { "User-Agent": MOBILE_UA } });
    if (!resp.ok) throw new DouyinError("抖音公开分享页访问失败");
    html = await resp.text();
  } catch (e) {
    throw shareError(e);
  }
  try {
    return { info: parseRouterData(html, url), cookieValid, diagnosis };
  } catch (e) {
    throw shareError(e);
  }
}

/**
 * 分享页兜底失败时，真正该报的是 Cookie 的问题——分享页早就不返回数据了，
 * 报“分享页读不到数据”只会把人往错的方向带。
 */
function fallbackError(
  fallbackErr: unknown,
  cookie: string,
  cookieValid?: boolean,
  diagnosis?: string,
): DouyinError {
  if (!cookie) {
    return new DouyinError(
      "抖音解析需要有效 Cookie：公开分享页已不再返回作品数据，请配置 DOUYIN_COOKIE",
    );
  }
  if (cookieValid === false) {
    return new DouyinError(
      `抖音 Cookie 已失效或被拦截，请重新导出 Cookie${diagnosis ? `（${diagnosis}）` : ""}`,
    );
  }
  return fallbackErr instanceof DouyinError
    ? fallbackErr
    : new DouyinError(fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr));
}
