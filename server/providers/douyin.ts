import { randomUUID } from "node:crypto";
import {
  UA,
  allowedUrl,
  coverOf,
  extractLink,
  platformFetch,
  type Plan,
} from "./common.ts";

export function douyinOriginalPlan(id: string, payload: any): Plan | undefined {
  const music = payload?.music_info;
  if (
    payload?.status_code !== 0 ||
    music?.id_str !== id ||
    typeof music.title !== "string" ||
    !music.title.trim() ||
    music.is_restricted === true
  ) {
    return;
  }
  const urls = Array.isArray(music.play_url?.url_list)
    ? music.play_url.url_list.filter((value: unknown): value is string => {
        if (typeof value !== "string") return false;
        try {
          return allowedUrl(value).protocol === "https:";
        } catch {
          return false;
        }
      })
    : [];
  const [url, ...backupUrls] = [...new Set<string>(urls)];
  if (!url) return;
  const duration = Number(music.duration);
  return {
    resource: {
      token: randomUUID(),
      sourceId: id,
      platform: "qishui",
      audioSource: "douyin",
      title: music.title.replace(/^@(?=.+)/, ""),
      artist: String(music.author || music.owner_nickname || ""),
      cover: coverOf(music.cover_large || music.cover_medium),
      duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
      completeness: "preview",
      note: "使用同编号的抖音原声音频。",
      choices: [{ id: "original", label: "抖音原声", format: "audio", quality: "douyin_original" }],
    },
    streams: [
      {
        id: "original",
        url,
        backupUrls,
        format: "audio",
        headers: { Referer: "https://www.douyin.com/", "User-Agent": UA },
      },
    ],
    createdAt: Date.now(),
  };
}

export function findVideo(value: any, id: string, depth = 0): any {
  if (!value || typeof value !== "object" || depth > 16) return null;
  if (String(value.aweme_id || value.awemeId || "") === id && value.video) {
    return value;
  }
  for (const v of Object.values(value)) {
    const found = findVideo(v, id, depth + 1);
    if (found) return found;
  }
  return null;
}

export function douyinPlan(video: any, id: string): Plan {
  const v = video.video;
  const candidates = [
    v.play_addr,
    v.playAddr,
    ...(v.bit_rate || v.bitRate || []).map(
      (x: any) => x.play_addr || x.playAddr,
    ),
  ].filter(Boolean);
  const address = candidates
    .map((x) => x.url_list?.[0] || x.urlList?.[0] || x.src)
    .find(Boolean);
  if (!address) throw new Error("视频没有可用音轨，可能已删除或需要登录。");
  return {
    resource: {
      token: randomUUID(),
      platform: "douyin",
      sourceId: id,
      title: video.desc || video.caption || "抖音视频原声",
      artist: video.author?.nickname || "抖音作者",
      cover: coverOf(v.cover || v.origin_cover || v.originCover),
      duration: Number(v.duration || video.duration || 0) / 1000,
      completeness: "full",
      note: "提取该视频实际音轨，包含视频中的人声、音乐与环境声。",
      choices: [{ id: "original", label: "视频原声", format: "mp4" }],
    },
    createdAt: Date.now(),
    streams: [
      {
        id: "original",
        url: address.replace("http://", "https://"),
        format: "mp4",
        headers: { Referer: "https://www.douyin.com/", "User-Agent": UA },
      },
    ],
  };
}

export async function resolveDouyin(
  input: string,
  cookie: string,
  browserResolve: (id: string) => Promise<any>,
): Promise<Plan> {
  const url = new URL(extractLink(input));
  if (!/(^|\.)(douyin|iesdouyin)\.com$/.test(url.hostname)) {
    throw new Error("请粘贴抖音的视频分享链接。");
  }
  url.protocol = "https:";
  const r = await platformFetch(url.href, {
    headers: cookie && url.hostname === "www.douyin.com" ? { Cookie: cookie } : {},
  });
  const finalUrl = new URL(r.url);
  const id =
    finalUrl.pathname.match(/^\/(?:video|note)\/(\d{15,22})(?:\/|$)/)?.[1] ||
    finalUrl.searchParams.get("modal_id");
  if (!id) throw new Error("没有找到视频编号，首版支持单条视频分享链接。");
  const html = await r.text();
  let video: any = null;
  for (const pattern of [
    /<script[^>]*id="RENDER_DATA"[^>]*>([\s\S]*?)<\/script>/,
    /window\._ROUTER_DATA\s*=\s*([\s\S]*?)<\/script>/,
  ]) {
    const m = html.match(pattern);
    if (m) {
      try {
        video = findVideo(
          JSON.parse(decodeURIComponent(m[1].replace(/;\s*$/, ""))),
          id,
        );
      } catch {}
    }
    if (video) break;
  }
  if (!video) video = await browserResolve(id);
  return douyinPlan(video, id);
}
