import { Router } from "express";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Resource, VideoMetadata, VideoTask } from "../../shared/types.ts";
import { extractLink, type Plan } from "../providers.ts";
import { isBilibiliLink, videoErrorMessage, type VideoPlan } from "../video.ts";
import type { VideoQueue } from "../video-queue.ts";
import { existingDirectory, type OutputStorage } from "../storage.ts";
import { chooseNative } from "../native-picker.ts";
import { checkedMediaFile } from "../backup.ts";

export interface VideoRouterDeps {
  getClosing: () => boolean;
  storage: OutputStorage;
  videoQueue: VideoQueue;
  videoPreviews: Map<string, { plan: VideoPlan; input: string; expires: number }>;
  resolvingVideo: Map<string, Promise<VideoPlan>>;
  deletingJobs: Set<string>;
  relocatingJobs: Set<string>;
  retryLocks: Set<string>;
  readVideoPlan: (input: string, expected?: VideoMetadata) => Promise<VideoPlan>;
  retryVideo: (id: string) => Promise<VideoTask>;
  register: (plan: Plan) => Resource;
  openFolder: (directory: string) => Promise<void>;
  requireRecordRemoval: (body: unknown) => void;
  runDeletion: (id: string, action: () => Promise<void>) => Promise<void>;
  removeVideoRecord: (id: string) => void;
}

function videoInput(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 10000)
    throw new Error("请粘贴一条视频分享链接。");
  return value.trim();
}

function storableVideoLink(input: string) {
  try {
    const url = new URL(extractLink(input));
    const pageKey = isBilibiliLink(url) ? "p" : "modal_id";
    const page = url.searchParams.get(pageKey);
    url.search = "";
    url.hash = "";
    if (page && /^\d+$/.test(page)) url.searchParams.set(pageKey, page);
    return url.href;
  } catch {
    return `无效链接 ${createHash("sha256").update(input).digest("hex")}`;
  }
}

export function publicVideo(task: VideoTask) {
  const { checksum: _checksum, ...visible } = task;
  return {
    ...visible,
    fileExists: task.status === "completed" ? !task.detached && !!task.filePath && existsSync(task.filePath) : undefined,
  };
}

export function createVideoRouter(deps: VideoRouterDeps) {
  const router = Router();
  const {
    getClosing, storage, videoQueue, videoPreviews, resolvingVideo,
    deletingJobs, relocatingJobs, retryLocks, readVideoPlan, retryVideo,
    register, openFolder, requireRecordRemoval, runDeletion, removeVideoRecord,
  } = deps;

  async function savedVideo(id: string) {
    const task = videoQueue.tasks.get(id);
    if (task?.status !== "completed" || !task.filePath || task.detached) return undefined;
    const stat = await lstat(task.filePath).catch(() => undefined);
    return stat?.isFile() ? task.filePath : undefined;
  }

  router.post("/api/video/resolve", async (req, res, next) => {
    try {
      const input = videoInput(req.body?.input);
      let pending = resolvingVideo.get(input);
      if (!pending) {
        if (resolvingVideo.size >= 2) throw new Error("有视频正在解析，请稍后再试。");
        pending = readVideoPlan(input).finally(() => resolvingVideo.delete(input));
        resolvingVideo.set(input, pending);
      }
      const plan = await pending;
      const now = Date.now();
      for (const [id, preview] of videoPreviews) if (preview.expires <= now) videoPreviews.delete(id);
      if (videoPreviews.size >= 100) videoPreviews.delete(videoPreviews.keys().next().value!);
      const id = randomUUID();
      videoPreviews.set(id, { plan, input, expires: now + 5 * 60_000 });
      res.json({ id, ...plan.metadata });
    } catch (error) { next(new Error(videoErrorMessage(error))); }
  });

  router.post("/api/video", (req, res, next) => {
    try {
      if (getClosing()) throw new Error("拾音正在退出。");
      const previewId = req.body?.previewId;
      const destination = () => req.body?.outputDir === undefined
        ? storage.directory("video") : existingDirectory(req.body.outputDir);
      if (previewId !== undefined) {
        const preview = typeof previewId === "string" ? videoPreviews.get(previewId) : undefined;
        if (!preview || preview.expires <= Date.now()) return res.status(410).json({ error: "解析结果已过期，请重新解析链接。" });
        return res.json(publicVideo(videoQueue.add(storableVideoLink(preview.input), destination(), preview.plan)));
      }
      const input = videoInput(req.body?.input);
      res.json(publicVideo(videoQueue.add(storableVideoLink(input), destination())));
    } catch (error) { next(error); }
  });

  router.post("/api/video/resolve-audio", (req, res, next) => {
    try {
      const preview = typeof req.body?.previewId === "string" && videoPreviews.get(req.body.previewId);
      if (!preview || preview.expires <= Date.now()) throw new Error("解析结果已过期，请重新解析视频。");
      if (preview.plan.metadata.platform !== "bilibili" || !preview.plan.audioPlan?.streams.length)
        throw new Error("平台没有返回可提取的音轨。");
      res.json(register(preview.plan.audioPlan));
    } catch (error) { next(error); }
  });

  router.post("/api/video/:id/retry", async (req, res, next) => {
    try { res.json(publicVideo(await retryVideo(req.params.id))); }
    catch (error) { next(error); }
  });

  router.post("/api/video/:id/cancel", (req, res, next) => {
    try { res.json(publicVideo(videoQueue.cancel(req.params.id))); }
    catch (error) { next(error); }
  });

  router.get("/api/video/:id/media", async (req, res) => {
    const file = await savedVideo(req.params.id);
    if (!file) return res.sendStatus(404);
    res.sendFile(file);
  });

  router.post("/api/video/:id/open-folder", async (req, res, next) => {
    try {
      const file = await savedVideo(req.params.id);
      if (!file) return res.status(404).json({ error: "视频文件已移走或删除。" });
      await openFolder(path.dirname(file));
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  router.post("/api/video/:id/relocate", async (req, res, next) => {
    const task = videoQueue.tasks.get(req.params.id);
    if (task?.status !== "completed" || !task.checksum)
      return res.status(400).json({ error: "此视频没有可用的文件校验记录，请重新导入。" });
    if (deletingJobs.has(task.id) || relocatingJobs.has(task.id))
      return res.status(409).json({ error: "视频记录正在更新，请稍后重试。" });
    relocatingJobs.add(task.id);
    try {
      const selected = await chooseNative("file", task.filePath ? path.dirname(task.filePath) : storage.describe("video").outputDir);
      if (!selected) return res.json(null);
      if (!await checkedMediaFile(selected, task.checksum, "video")) throw new Error("文件与原视频不一致，请选择备份中的原视频。");
      if (videoQueue.tasks.get(task.id) !== task) throw new Error("视频记录已变化，请刷新后重试。");
      task.filePath = selected;
      task.detached = undefined;
      videoQueue.save(task);
      res.json(publicVideo(task));
    } catch (error) { next(error); }
    finally { relocatingJobs.delete(task.id); }
  });

  router.get("/api/videos", (_, res) => res.json([...videoQueue.tasks.values()].reverse().map(publicVideo)));
  router.get("/api/video-current", (_, res) => {
    const task = [...videoQueue.tasks.values()].at(-1);
    res.json(task ? publicVideo(task) : null);
  });
  router.get("/api/video/queue", (_, res) => res.json(videoQueue.state()));
  router.post("/api/video/queue", (req, res) => {
    if (typeof req.body?.paused !== "boolean") return res.status(400).json({ error: "队列状态无效。" });
    res.json(videoQueue.setPaused(req.body.paused));
  });
  router.get("/api/video/:id", (req, res) => {
    const task = videoQueue.tasks.get(req.params.id);
    if (!task) return res.status(404).json({ error: "视频任务不存在，请重新解析。" });
    res.json(publicVideo(task));
  });

  router.post("/api/video/:id/remove", async (req, res, next) => {
    try {
      const id = req.params.id;
      const task = videoQueue.tasks.get(id);
      if (!task) return res.status(404).json({ error: "视频任务不存在。" });
      requireRecordRemoval(req.body);
      await runDeletion(id, async () => {
        if (retryLocks.has(id)) throw new Error("视频正在恢复，请稍后再删除。");
        if (relocatingJobs.has(id)) throw new Error("视频正在重新关联，请稍后再移除记录。");
        removeVideoRecord(id);
      });
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  return router;
}
