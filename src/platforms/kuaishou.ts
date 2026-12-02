/**
 * 快手解析模块。读取公开分享页提供的视频和图集资源。
 */

import type { MediaAsset, VideoInfo } from "../models";
import { validatePublicUrl } from "../security";

const KUAISHOU_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";

class KuaishouError extends Error {}

const PAGE_HOSTS = new Set([
  "kuaishou.com", "www.kuaishou.com", "m.kuaishou.com", "v.kuaishou.com",
  "m.gifshow.com", "v.m.chenzhongtech.com",
]);
const MEDIA_DOMAINS = ["kwaicdn.com", "kwimgs.com", "yximgs.com", "kuaishou.com"];

function isMobileSharePage(target: URL): boolean {
  return target.protocol === "https:"
    && (target.hostname === "c.kuaishou.com" || /^[a-z0-9-]+\.m\.chenzhongtech\.com$/.test(target.hostname))
    && /^\/fw\/photo\/[a-zA-Z0-9_-]+\/?$/.test(target.pathname);
}

export function isKuaishouPageUrl(url: string): boolean {
  const target = new URL(url);
  return ["http:", "https:"].includes(target.protocol)
    && !target.username && !target.password && !target.port
    && (PAGE_HOSTS.has(target.hostname) || isMobileSharePage(target));
}

export function isKuaishouMediaUrl(url: string): boolean {
  const host = new URL(url).hostname;
  return MEDIA_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function extractPhotoId(url: string): string | null {
  const m = new URL(url).pathname.match(/^\/(?:short-video|photo\/id|new-video)\/([A-Za-z0-9_-]+)\/?$/);
  return m?.[1] ?? null;
}

async function fetchSharePage(url: string): Promise<{ url: string; html: string }> {
  for (let hop = 0; hop <= 5; hop++) {
    if (!isKuaishouPageUrl(url)) break;
    if (hop > 0 && !PAGE_HOSTS.has(new URL(url).hostname)) await validatePublicUrl(url);
    const response = await fetch(url, {
      headers: { "User-Agent": KUAISHOU_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
      redirect: "manual",
    });
    if (response.ok) return { url, html: await response.text() };
    const location = response.headers.get("Location");
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
    url = new URL(location, url).href;
  }
  throw new KuaishouError("快手公开分享页暂时无法访问，请检查链接或稍后重试。");
}

type SharePhoto = {
  id?: string;
  photoId?: string;
  caption?: string;
  userName?: string;
  duration?: number;
  coverUrls?: { url?: string }[];
  mainMvUrls?: { url?: string }[];
  atlas?: unknown;
  ext_params?: unknown;
};

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

function publicMediaUrl(value: unknown, base?: string): URL | undefined {
  if (typeof value !== "string" || !value.trim()) return;
  try {
    const url = new URL(value, base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return;
    if (!isKuaishouMediaUrl(url.href)) return;
    url.protocol = "https:";
    return url;
  } catch {
    return;
  }
}

function atlasImages(photo: SharePhoto): MediaAsset[] {
  for (const data of [photo.atlas, asRecord(photo.ext_params).atlas]) {
    const atlas = asRecord(data);
    if (!Array.isArray(atlas.list)) continue;
    const domains = [...asList(atlas.cdn), ...asList(atlas.cdnList)];
    const origins = domains.flatMap((entry) => {
      const domain = typeof entry === "string" ? entry : asRecord(entry).cdn;
      if (typeof domain !== "string" || !domain.trim()) return [];
      const url = publicMediaUrl(/^https?:\/\//i.test(domain) ? domain : `https://${domain.replace(/^\/\//, "")}`);
      return url ? [url.origin] : [];
    });
    const assets: MediaAsset[] = [];
    const seen = new Set<string>();
    for (const entry of atlas.list) {
      const path = typeof entry === "string" ? entry : asRecord(entry).url;
      let image = publicMediaUrl(path);
      if (!image) {
        for (const origin of origins) {
          image = publicMediaUrl(path, origin);
          if (image) break;
        }
      }
      if (!image || seen.has(image.href)) continue;
      seen.add(image.href);
      const ext = image.pathname.match(/\.(jpe?g|png|webp|gif|avif|heic)$/i)?.[0].toLowerCase() ?? "";
      assets.push({
        kind: "image", url: image.href,
        filename: `图片_${String(assets.length + 1).padStart(2, "0")}${ext}`,
      });
    }
    if (assets.length) return assets;
  }
  return [];
}

function atlasInfo(photo: SharePhoto, pageUrl: string, uploader?: string): VideoInfo | null {
  const assets = atlasImages(photo);
  if (!assets.length) return null;
  return {
    id: photo.photoId ?? photo.id ?? extractPhotoId(pageUrl) ?? "",
    title: photo.caption || "快手图文作品",
    uploader: uploader ?? photo.userName ?? null,
    duration: null,
    thumbnail: assets[0].url,
    webpage_url: pageUrl,
    media_type: "gallery",
    assets,
    formats: [{
      id: "gallery", label: `图文合集 · ${assets.length} 张图片`,
      ext: "zip", height: null, filesize: null, has_audio: false,
    }],
  };
}

function parseMobileShare(url: string, html: string): VideoInfo | null {
  if (!new URL(url).pathname.startsWith("/fw/photo/")) return null;
  const stateMatch = html.match(/window\.INIT_STATE\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/);
  if (!stateMatch) return null;
  const state = JSON.parse(stateMatch[1]) as Record<string, { photo?: SharePhoto } | null>;
  const entries = Object.values(state).flatMap((entry) => {
    const photo = entry?.photo;
    return photo && (Array.isArray(photo.mainMvUrls) || photo.atlas || asRecord(photo.ext_params).atlas) ? [photo] : [];
  });
  const pathId = new URL(url).pathname.split("/").filter(Boolean).at(-1);
  const photo = entries.length === 1 ? entries[0] : entries.find((item) => item.photoId === pathId || item.id === pathId);
  if (!photo) return null;
  const gallery = atlasInfo(photo, url);
  if (gallery) return gallery;
  for (const item of photo.mainMvUrls ?? []) {
    const media = publicMediaUrl(item?.url, url);
    if (!media || !/\.mp4$/i.test(media.pathname)) continue;
    return {
      ...buildFromUrl(url, media.href, html),
      id: photo.photoId ?? "",
      title: photo.caption || "快手作品",
      uploader: photo.userName ?? null,
      duration: typeof photo.duration === "number" ? photo.duration / 1000 : null,
      thumbnail: photo.coverUrls?.[0]?.url ?? null,
    };
  }
  return null;
}

/** 策略 1：GraphQL API */
async function tryGraphQL(photoId: string): Promise<VideoInfo | null> {
  try {
    const resp = await fetch("https://www.kuaishou.com/graphql", {
      method: "POST",
      headers: {
        "User-Agent": KUAISHOU_UA,
        "Content-Type": "application/json",
        Referer: `https://www.kuaishou.com/short-video/${photoId}`,
      },
      body: JSON.stringify({
        operationName: "visionVideoDetail",
        query: `query visionVideoDetail($photoId: String, $type: String, $page: String, $webPageArea: String) {
          visionVideoDetail(photoId: $photoId, type: $type, page: $page, webPageArea: $webPageArea) {
            photo {
              id duration caption coverUrl photoUrl
              videoResource {
                adaptive { url hdrUrl } hd { url } ld { url } sd { url }
              }
            }
            author { name id }
          }
        }`,
        variables: { photoId, type: "VIDEO", page: "search_instant", webPageArea: "brilliantSearch" },
      }),
    });
    if (!resp.ok) return null;
    const result = (await resp.json()) as any;
    const photo = result?.data?.visionVideoDetail?.photo;
    if (!photo) return null;

    const vr = photo.videoResource;
    const videoUrl =
      vr?.adaptive?.url ?? vr?.adaptive?.hdrUrl ?? vr?.hd?.url ?? vr?.ld?.url ?? vr?.sd?.url;
    const downloadUrl = videoUrl ?? photo.photoUrl;
    if (!downloadUrl) return null;

    return {
      id: photo.id ?? photoId,
      title: photo.caption ?? "快手作品",
      uploader: photo.author?.name ?? null,
      duration: typeof photo.duration === "number" ? photo.duration / 1000 : null,
      thumbnail: photo.coverUrl ?? null,
      webpage_url: `https://www.kuaishou.com/short-video/${photoId}`,
      download_url: downloadUrl,
      media_type: "video",
      assets: [],
      formats: [{ id: "default", label: "MP4 · 大小未知", ext: "mp4", height: null, filesize: null, has_audio: true }],
    };
  } catch {
    return null;
  }
}

/** 策略 2：读取桌面分享页的 Apollo 缓存 */
function tryHtmlApollo(url: string, html: string): VideoInfo | null {
  try {
    const apolloMatch = html.match(/window\.(?:__APOLLO_STATE__|APOLLO_STATE)\s*=\s*(\{.*?\})\s*;?\s*(?:<\/script>|\n)/s);
    if (!apolloMatch) return null;

    const data = JSON.parse(apolloMatch[1]) as Record<string, any>;
    const graphPayloads = Object.values(data).filter(
      (v: any) => v && typeof v === "object" && ("photo" in v || "photos" in v || "photoId" in v),
    );

    const photoId = extractPhotoId(url);
    if (photoId) {
      // Apollo 可能将作品与作者放在独立的缓存项里。
      const resolve = (value: unknown): Record<string, unknown> => {
        const item = asRecord(value);
        const key = item.__ref ?? (item.type === "id" ? item.id : undefined);
        return typeof key === "string" ? asRecord(data[key]) : item;
      };
      for (const candidate of graphPayloads) {
        const payload = asRecord(candidate);
        const photo = resolve(payload.photo);
        if (photo.id !== photoId && photo.photoId !== photoId) continue;
        const author = resolve(payload.author).name;
        const gallery = atlasInfo(photo, url, typeof author === "string" ? author : undefined);
        if (gallery) return gallery;
      }
    }

    for (const payload of graphPayloads) {
      const photo = (payload as any).photo ?? (payload as any).photos?.[0];
      if (!photo) continue;
      const vr = (photo as any).videoResource;
      const videoUrl =
        vr?.adaptive?.url ?? vr?.adaptive?.hdrUrl ?? vr?.hd?.url ?? vr?.ld?.url ?? vr?.sd?.url;
      const downloadUrl = videoUrl ?? (photo as any).photoUrl;
      if (!downloadUrl) continue;

      return {
        id: (photo as any).id ?? (photo as any).photoId ?? "",
        title: (photo as any).caption ?? "快手作品",
        uploader: (payload as any).author?.name ?? null,
        duration: typeof (photo as any).duration === "number" ? (photo as any).duration / 1000 : null,
        thumbnail: (photo as any).coverUrl ?? null,
        webpage_url: url,
        download_url: downloadUrl,
        media_type: "video",
        assets: [],
        formats: [{ id: "default", label: "MP4 · 大小未知", ext: "mp4", height: null, filesize: null, has_audio: true }],
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** 策略 3：从 HTML 中直接提取 <video src> / ld+json / og:video */
function tryHtmlScrape(url: string, html: string): VideoInfo | null {
  try {
    // A) <video src="...">
    const videoMatch = html.match(/<video[^>]+src\s*=\s*["']([^"']+\.(?:mp4|m3u8|mov)(?:\?[^"']*)?)["']/i);
    if (videoMatch) {
      return buildFromUrl(url, videoMatch[1], html);
    }

    // B) application/ld+json 中 encoding.contentUrl / thumbnailUrl / name
    const ldMatch = html.match(/"@type"\s*:\s*"VideoObject"[\s\S]*?"contentUrl"\s*:\s*"([^"]+)"/i);
    if (ldMatch) {
      return buildFromUrl(url, ldMatch[1], html);
    }

    // C) og:video / video:secure_url
    const ogMatch = html.match(/<meta[^>]+(?:name|property)="(?:og:video|video:secure_url)"[^>]+content="([^"]+)"/i);
    if (ogMatch) {
      return buildFromUrl(url, ogMatch[1], html);
    }

    return null;
  } catch {
    return null;
  }
}

function buildFromUrl(pageUrl: string, downloadUrl: string, html: string): VideoInfo {
  // 抓 title / thumbnail / description
  const titleMatch =
    html.match(/<meta[^>]+name="title"[^>]+content="([^"]+)"/i) ??
    html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i) ??
    html.match(/<title>([^<]+)<\/title>/i);
  const thumbMatch =
    html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i) ??
    html.match(/<meta[^>]+name="og:image"[^>]+content="([^"]+)"/i);

  return {
    id: "",
    title: titleMatch?.[1]?.trim() ?? "快手作品",
    uploader: null,
    duration: null,
    thumbnail: thumbMatch?.[1] ?? null,
    webpage_url: pageUrl,
    download_url: downloadUrl,
    media_type: "video",
    assets: [],
    formats: [{ id: "default", label: "MP4 · 大小未知", ext: "mp4", height: null, filesize: null, has_audio: true }],
  };
}

export async function extractKuaishou(url: string): Promise<VideoInfo> {
  const page = await fetchSharePage(url);
  let mobile: VideoInfo | null = null;
  try {
    mobile = parseMobileShare(page.url, page.html);
  } catch {
    // 公开页面的数据格式不匹配时，继续检查其他 HTML 元数据。
  }
  const publicMedia = mobile ?? tryHtmlApollo(page.url, page.html) ?? tryHtmlScrape(page.url, page.html);
  if (publicMedia) return publicMedia;
  const photoId = extractPhotoId(page.url);
  const detail = photoId ? await tryGraphQL(photoId) : null;
  if (detail) return detail;

  throw new KuaishouError(
    "无法解析快手作品信息，请检查链接是否有效，或该作品需要登录/已删除。",
  );
}
