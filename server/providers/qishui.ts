import { randomUUID } from "node:crypto";
import {
  completeness,
  coverOf,
  extractLink,
  modelOf,
  platformFetch,
  type Plan,
} from "./common.ts";

function qualityLabel(value: string) {
  return (
    (
      {
        medium: "标准音质",
        higher: "高音质",
        highest: "极高音质",
        lossless: "无损音质",
        hi_res: "Hi-Res",
        spatial: "空间音频",
      } as Record<string, string>
    )[value] || "可用音质"
  );
}

function formatLrcTimestamp(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  const minutes = Math.floor(safe / 60000);
  const seconds = Math.floor((safe % 60000) / 1000);
  const centiseconds = Math.floor((safe % 1000) / 10);
  return `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centiseconds).padStart(2, "0")}]`;
}

export function extractQishuiLyrics(lyric: any): string | undefined {
  if (!lyric) return undefined;
  if (typeof lyric === "string") {
    const cleaned = lyric.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
    return cleaned || undefined;
  }
  if (typeof lyric.content === "string" && lyric.content.trim()) {
    const cleaned = lyric.content.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
    if (cleaned) return cleaned;
  }
  if (Array.isArray(lyric.sentences) && lyric.sentences.length) {
    const lines = lyric.sentences
      .map((item: any) => {
        const text = typeof item?.text === "string" ? item.text.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").trim() : "";
        if (!text) return "";
        const startMs = Number(item?.startMs ?? item?.start_ms ?? item?.time);
        return Number.isFinite(startMs) && startMs >= 0 ? `${formatLrcTimestamp(startMs)}${text}` : text;
      })
      .filter(Boolean);
    if (lines.length) return lines.join("\n");
  }
  return undefined;
}

function extractReleaseYear(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const year = new Date(ms).getUTCFullYear();
    if (year >= 1900 && year <= 2100) return String(year);
  }
  if (typeof value === "string") {
    const match = value.match(/\b(19\d{2}|20\d{2}|2100)\b/);
    if (match) return match[1];
  }
  return undefined;
}

export function buildQishuiPlan(
  track: any,
  player: any,
  origin: "seo" | "account",
  additionalNote = "",
  lyric?: any,
): Plan {
  const model = modelOf(player?.video_model);
  if (!track?.name || !model?.video_list?.length) {
    throw new Error("该歌曲暂时没有可用的播放资源。");
  }
  const full = Number(track.duration) / 1000;
  const duration = Number(model.video_duration) || 0;
  const preview =
    Number(track.audition_info?.duration_ms || track.preview?.duration) / 1000;
  let state = completeness(full, duration, preview);
  const fullVid = String(track.vid || "");
  const previewVid = String(track.audition_info?.vid || track.preview?.vid || "");
  if (
    String(model.video_id || "") === previewVid &&
    previewVid &&
    full > duration + 0.5
  ) {
    state = "preview";
  }
  const matchesDuration = full > 0 && Math.abs(full - duration) < 1;
  const matchesFullVid =
    fullVid && String(model.video_id) === fullVid && fullVid !== previewVid;
  const matchedAccount =
    origin === "account" &&
    [String(track.id), fullVid].includes(String(player.media_id || "")) &&
    matchesFullVid;
  if (
    state === "unknown" &&
    matchesDuration &&
    (!track.label_info?.only_vip_playable || matchedAccount)
  ) {
    state = "full";
  }
  const note =
    state === "preview"
      ? "平台当前只提供试听片段。账号连接与歌曲可用权限会分别检查。"
      : state === "full"
        ? "资源标识与歌曲完整时长相符。"
        : "完整性尚未确认，请核对实际资源时长。";
  const streams = model.video_list
    .map((stream: any, i: number) => ({
      id: String(i),
      url: stream.main_url || stream.backup_url,
      backupUrls:
        stream.main_url && stream.backup_url && stream.main_url !== stream.backup_url
          ? [stream.backup_url]
          : undefined,
      format: stream.video_meta?.vtype || stream.format || "m4a",
      auth:
        stream.encrypt_info?.spade_a ||
        stream.encrypt_info?.play_auth ||
        stream.play_auth ||
        stream.spade_a ||
        player.play_auth ||
        player.spade_a,
      meta: stream.video_meta || stream,
    }))
    .filter((v: any) => v.url);
  if (!streams.length) throw new Error("平台未返回可用音频地址。");
  const expiries = [Number(player.expire_at), Number(model.url_expire)]
    .filter((x) => x > 1e9)
    .map((x) => (x < 1e12 ? x * 1000 : x));
  const albumName = typeof track.album?.name === "string" ? track.album.name.trim() : "";
  const releaseYear = extractReleaseYear(track.album?.release_date ?? track.release_date);
  const lyricsText = extractQishuiLyrics(lyric ?? track.lyric);
  return {
    resource: {
      token: randomUUID(),
      platform: "qishui",
      sourceId: String(track.id),
      title: track.name,
      artist: (track.artists || []).map((a: any) => a.name).join(" / "),
      cover: coverOf(track.album?.url_cover),
      ...(albumName ? { album: albumName } : {}),
      ...(releaseYear ? { year: releaseYear } : {}),
      ...(lyricsText ? { lyrics: lyricsText } : {}),
      duration,
      expectedDuration: full,
      completeness: state,
      note: note + (additionalNote ? " " + additionalNote : ""),
      choices: streams.map((v: any) => ({
        id: v.id,
        label:
          qualityLabel(v.meta.quality) +
          (Number(v.meta.bitrate) > 0
            ? ` · ${Math.round(Number(v.meta.bitrate) / 1000)} kbps`
            : ""),
        format: v.format,
        bitrate: Number(v.meta.bitrate) || undefined,
        quality: v.meta.quality,
      })),
    },
    streams,
    createdAt: Date.now(),
    expiresAt: expiries.length ? Math.min(...expiries) : undefined,
  };
}

export type QishuiResolveOptions = {
  signal?: AbortSignal;
  preview?: boolean;
  douyinOriginal?: (id: string, signal?: AbortSignal) => Promise<Plan>;
};

export async function resolveQishui(
  input: string,
  cookie = "",
  options?: QishuiResolveOptions,
): Promise<Plan> {
  const r = await platformFetch(extractLink(input));
  const trackId =
    new URL(r.url).searchParams.get("track_id") ||
    input.match(/track_id=(\d+)/)?.[1];
  if (!trackId) {
    throw new Error(
      new URL(r.url).searchParams.has("playlist_id")
        ? "这是汽水歌单。可以先打开歌单，再选择要提取的歌曲。"
        : "没有找到歌曲编号，请复制单首歌曲的分享链接。",
    );
  }
  return resolveQishuiTrack(trackId, cookie, options);
}

function accountPlayerMatches(track: any, player: any) {
  const mediaId = String(player?.media_id || "");
  if (mediaId === track.id) return true;
  const modelId = String(modelOf(player?.video_model)?.video_id || "");
  return (
    !!modelId &&
    mediaId === modelId &&
    (!track.vid ||
      [track.vid, track.audition_info?.vid, track.preview?.vid].includes(modelId))
  );
}

async function readQishuiAccountPlan(
  track: any,
  mediaType: "track" | "ugc_clip",
  cookie: string,
  signal?: AbortSignal,
  base?: Plan,
  lyric?: any,
) {
  const query = new URLSearchParams({
    aid: "386088",
    device_platform: "web",
    media_type: mediaType,
    media_id: track.id,
    queue_type: "search_one_track",
  });
  const payload = (await (
    await platformFetch(`https://api.qishui.com/luna/media-player?${query}`, {
      headers: { Cookie: cookie },
      signal,
    })
  ).json()) as any;
  if (payload.status_code || payload.status_info?.status_code) return;
  const infos = Array.isArray(payload.player_infos)
    ? payload.player_infos
    : [payload.player_info];
  const candidates: Plan[] = [];
  for (const info of infos) {
    if (!accountPlayerMatches(track, info)) continue;
    try {
      const plan = buildQishuiPlan(track, info, "account", "", lyric);
      if (
        !base ||
        (plan.resource.duration >= base.resource.duration - 0.5 &&
          (base.resource.completeness !== "full" ||
            plan.resource.completeness === "full"))
      ) {
        candidates.push(plan);
      }
    } catch {
      /* Other returned quality groups may still be playable. */
    }
  }
  return candidates.sort((a, b) => b.resource.duration - a.resource.duration)[0];
}

export async function resolveQishuiTrack(
  trackId: string,
  cookie = "",
  { signal, preview = false, douyinOriginal }: QishuiResolveOptions = {},
): Promise<Plan> {
  if (!/^[1-9]\d{5,24}$/.test(trackId)) throw new Error("歌曲编号无效。");
  let track: any;
  let seoLyric: any;
  let base: Plan | undefined;
  let publicError: unknown;
  let originalCandidate = false;
  try {
    const seo = (await (
      await platformFetch(
        `https://beta-luna.douyin.com/luna/h5/seo_track?track_id=${trackId}&device_platform=web`,
        { signal },
      )
    ).json()) as any;
    originalCandidate = seo.status_code === 1000091;
    seoLyric = seo.lyric ?? seo.seo_track?.lyric;
    if (seo.seo_track?.track?.id === trackId) {
      track = seo.seo_track.track;
      originalCandidate ||= track.media_type === "ugc_clip";
      base = buildQishuiPlan(track, seo.track_player, "seo", "", seoLyric);
    }
  } catch (error) {
    signal?.throwIfAborted();
    publicError = error;
  }
  if (cookie && (track || preview)) {
    // The share page omits metadata for some originals. Only the preview route can use a player response alone.
    const metadata = track || { id: trackId, name: "汽水音乐" };
    const mediaTypes: ("track" | "ugc_clip")[] =
      preview && !base
        ? track?.media_type === "ugc_clip"
          ? ["ugc_clip", "track"]
          : ["track", "ugc_clip"]
        : ["track"];
    let accountError: unknown;
    for (const mediaType of mediaTypes) {
      try {
        const plan = await readQishuiAccountPlan(
          metadata,
          mediaType,
          cookie,
          signal,
          base,
          seoLyric,
        );
        if (plan) return plan;
      } catch (error) {
        signal?.throwIfAborted();
        accountError = error;
      }
    }
    if (base) {
      base.resource.note += accountError
        ? " 账号取流暂未成功，可检查登录状态后重试。"
        : " 本次账号请求未取得更完整的可用资源。";
    } else if (accountError) {
      publicError = accountError;
    }
  }
  if (base) return base;
  if (originalCandidate && douyinOriginal) {
    try {
      return await douyinOriginal(trackId, signal);
    } catch {
      signal?.throwIfAborted();
      if (cookie) {
        try {
          const plan = await readQishuiAccountPlan(
            track || { id: trackId, name: "抖音原声" },
            "ugc_clip",
            cookie,
            signal,
          );
          if (plan) {
            Object.assign(plan.resource, {
              audioSource: "douyin",
              completeness: "preview",
              note: "使用同编号的抖音原声音频。",
            });
            return plan;
          }
        } catch {
          signal?.throwIfAborted();
        }
      }
      throw new Error("汽水和抖音暂未返回这段原声的可用音频。");
    }
  }
  if (publicError && (!track || !preview)) throw publicError;
  throw new Error(
    preview ? "汽水暂未提供这首歌的试听资源。" : "汽水没有返回该歌曲的可用资源。",
  );
}
