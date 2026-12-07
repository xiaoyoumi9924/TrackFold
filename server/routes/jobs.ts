import { Router } from "express";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { AudioQueueState, Job, LibrarySettings } from "../../shared/types.ts";
import type { CompletionTracker } from "../completion-notifications.ts";
import type { EventBus } from "../events.ts";
import { desktopOpenPath, parentPort } from "../desktop-bridge.ts";
import { outputTitle } from "../library.ts";
import { probe, run } from "../media.ts";
import { chooseNative } from "../native-picker.ts";
import type { Plan } from "../providers.ts";
import { retryFailures } from "../retry-bulk.ts";
import { checkSeparationRuntime, separate } from "../separation.ts";
import {
  checksum,
  existingDirectory,
  jobFile,
  matchingFile,
  publishAudio,
  type OutputStorage,
  type PublishedCandidate,
} from "../storage.ts";
import { removeTemporary } from "../temporary-media.ts";

export interface JobsRouterDeps {
  db: DatabaseSync;
  clearPendingOutput: StatementSync;
  jobs: Map<string, Job>;
  queue: { job: Job; plan: Plan; choice: string }[];
  controllers: Map<string, AbortController>;
  running: Set<Promise<void>>;
  deletingJobs: Set<string>;
  relocatingJobs: Set<string>;
  retryLocks: Set<string>;
  temp: string;
  legacyOutput: string;
  storage: OutputStorage;
  audioQueueLimit: number;
  getOrganization: () => LibrarySettings;
  getCompletionTracker: () => CompletionTracker | undefined;
  isClosing: () => boolean;
  getQueuePaused: () => boolean;
  setQueuePaused: (paused: boolean) => void;
  getActive: () => number;
  incActive: () => void;
  decActive: () => void;
  setBulkRetryRunning: (busy: boolean) => void;
  getBulkRetryRunning: () => boolean;
  drain: () => void;
  audioQueueState: () => AudioQueueState;
  publicJob: (job: Job) => Job & { fileExists: boolean };
  createJob: (options: {
    token: string;
    format: string;
    choice?: string;
    allowPreview?: boolean;
    forceCopy?: boolean;
    metadata?: unknown;
    outputDir?: string;
    organization?: unknown;
    reuseActive?: boolean;
  }) => Job;
  save: (job: Job, changes?: Partial<Job>) => void;
  patch: (job: Job, data: Partial<Job>) => void;
  interruptedAudio: (job: Job, message?: string) => void;
  failBackgroundAudio: (job: Job, error: unknown) => void;
  prepareOutput: (id: string, file: PublishedCandidate) => void;
  releaseUpload: (plan: Plan, keepAvailable?: boolean) => Promise<void>;
  requireRecordRemoval: (body: unknown) => void;
  runDeletion: (id: string, action: () => Promise<void>) => Promise<void>;
  audioRemovalBlock: (id: string) => string | undefined;
  removeAudioRecord: (id: string) => void;
  retryRemote: (job: Job) => Promise<Job>;
  readableError: (error: unknown) => string;
  openFolder: (directory: string) => Promise<void>;
  events?: EventBus;
}

export function createJobsRouter(deps: JobsRouterDeps) {
  const router = Router();
  let separationBusy = false;

  router.get("/api/queue", (_, res) => res.json(deps.audioQueueState()));
  router.post("/api/queue", (req, res) => {
    if (typeof req.body.paused !== "boolean") {
      return res.status(400).json({ error: "队列状态无效。" });
    }
    deps.setQueuePaused(req.body.paused);
    if (!deps.getQueuePaused()) deps.drain();
    deps.events?.emit("queue");
    res.json(deps.audioQueueState());
  });

  router.get("/api/jobs", (_, res) =>
    res.json([...deps.jobs.values()].reverse().map(deps.publicJob)),
  );
  router.post("/api/jobs", (req, res, next) => {
    try {
      const sizeBefore = deps.jobs.size;
      const job = deps.createJob(req.body);
      const reused = deps.jobs.size === sizeBefore;
      res.status(reused ? 200 : 201).json({ ...deps.publicJob(job), reused });
    } catch (e) {
      next(e);
    }
  });

  router.post("/api/jobs/clear-incomplete", (req, res, next) => {
    const ids: unknown = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string" || !id)) {
      return res.status(400).json({ error: "请选择要清理的任务记录。" });
    }
    const unique = [...new Set<string>(ids)];
    if (
      unique.some((id) => {
        const job = deps.jobs.get(id);
        return (
          !job ||
          !["failed", "cancelled"].includes(job.status) ||
          deps.retryLocks.has(id) ||
          deps.controllers.has(id) ||
          deps.deletingJobs.has(id)
        );
      })
    ) {
      return res.status(409).json({ error: "部分任务的状态已变化，请刷新后再清理。" });
    }
    try {
      const remove = deps.db.prepare("DELETE FROM jobs WHERE id = ?");
      deps.db.exec("BEGIN");
      try {
        for (const id of unique) {
          remove.run(id);
          deps.clearPendingOutput.run(id);
        }
        deps.db.exec("COMMIT");
      } catch (error) {
        deps.db.exec("ROLLBACK");
        throw error;
      }
      const tracker = deps.getCompletionTracker();
      for (const id of unique) {
        deps.jobs.delete(id);
        tracker?.remove(id);
      }
      deps.events?.emit("jobs");
      res.json({ removed: unique.length });
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/jobs/retry-failed", async (req, res, next) => {
    const ids = req.body?.ids;
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 20 ||
      ids.some((id) => typeof id !== "string") ||
      new Set(ids).size !== ids.length
    ) {
      return res.status(400).json({ error: "请选择 1 至 20 条不同的失败任务。" });
    }
    if (deps.getBulkRetryRunning()) {
      return res.status(409).json({ error: "批量重试正在进行，请稍候。" });
    }
    if (deps.getQueuePaused()) {
      return res.status(409).json({ error: "队列已暂停，请先继续队列再批量重试。" });
    }
    deps.setBulkRetryRunning(true);
    let finish!: () => void;
    const tracked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    deps.running.add(tracked);
    try {
      const results = await retryFailures(ids, {
        find: (id) => deps.jobs.get(id),
        stopReason: () =>
          deps.isClosing() ? "应用正在退出" : deps.getQueuePaused() ? "队列已暂停" : undefined,
        isLocked: (id) => deps.retryLocks.has(id),
        retry: deps.retryRemote,
        describe: deps.readableError,
      });
      res.json({ results });
    } catch (error) {
      next(error);
    } finally {
      deps.setBulkRetryRunning(false);
      finish();
      deps.running.delete(tracked);
    }
  });

  router.post("/api/jobs/:id/choose-file", async (req, res, next) => {
    const job = deps.jobs.get(String(req.params.id));
    if (job?.status !== "completed") {
      return res.status(404).json({ error: "已完成的任务不存在。" });
    }
    try {
      res.json({
        path: await chooseNative(
          "file",
          path.dirname(jobFile(job, deps.legacyOutput) || deps.legacyOutput),
        ),
      });
    } catch (e) {
      next(e);
    }
  });

  router.post("/api/jobs/:id/relocate", async (req, res, next) => {
    const job = deps.jobs.get(String(req.params.id));
    if (!job) return res.status(404).json({ error: "任务不存在。" });
    if (deps.deletingJobs.has(job.id) || deps.relocatingJobs.has(job.id)) {
      return res.status(409).json({ error: "音频记录正在更新，请稍后重试。" });
    }
    deps.relocatingJobs.add(job.id);
    try {
      const filePath = await matchingFile(job, req.body.filePath);
      if (deps.jobs.get(job.id) !== job || deps.deletingJobs.has(job.id)) {
        throw new Error("音频记录已变化，请刷新后重试。");
      }
      deps.patch(job, {
        filePath,
        detached: undefined,
        filename: path.basename(filePath),
        outputDir: path.dirname(filePath),
      });
      res.json(deps.publicJob(job));
    } catch (e) {
      next(e);
    } finally {
      deps.relocatingJobs.delete(job.id);
    }
  });

  router.post("/api/jobs/:id/remove", async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const job = deps.jobs.get(id);
      if (job?.status !== "completed") throw new Error("只能删除已完成的音频。");
      deps.requireRecordRemoval(req.body);
      await deps.runDeletion(id, async () => {
        const block = deps.audioRemovalBlock(id);
        if (block) throw new Error(block);
        deps.removeAudioRecord(id);
      });
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/jobs/:id/retry", async (req, res, next) => {
    try {
      const job = deps.jobs.get(String(req.params.id));
      if (!job) return res.status(400).json({ error: "该任务当前不能重试。" });
      res.json(deps.publicJob(await deps.retryRemote(job)));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/jobs/:id/separate", async (req, res, next) => {
    try {
      if (deps.getQueuePaused()) throw new Error("任务队列已暂停，请先继续队列再开始分离。");
      if (separationBusy || deps.getActive() >= deps.audioQueueLimit) {
        throw new Error("当前处理任务较多，请等待后再分离。");
      }
      const component = await checkSeparationRuntime();
      if (!component.available) throw new Error(component.message);
      if (deps.isClosing()) throw new Error("应用正在退出，请重新打开后再分离。");
      if (deps.getQueuePaused()) throw new Error("任务队列已暂停，请先继续队列再开始分离。");
      if (separationBusy || deps.getActive() >= deps.audioQueueLimit) {
        throw new Error("当前处理任务较多，请等待后再分离。");
      }
      const parent = deps.jobs.get(String(req.params.id));
      const source = parent && jobFile(parent, deps.legacyOutput);
      if (parent && deps.deletingJobs.has(parent.id)) {
        throw new Error("音频正在移除，请稍后重试。");
      }
      if (parent?.status !== "completed" || !source || !existsSync(source) || !parent.checksum) {
        throw new Error("原音频不可用，请先重新定位或导入。");
      }
      const destination = existingDirectory(deps.storage.outputDir);
      const controller = new AbortController();
      const requested = req.body?.kind;
      if (requested !== undefined && requested !== "vocals" && requested !== "instrumental") {
        throw new Error("分离音轨类型无效。");
      }
      const kinds: ("vocals" | "instrumental")[] = requested
        ? [requested]
        : ["vocals", "instrumental"];
      const organization = deps.getOrganization();
      const stems = kinds.map((kind) => {
        const suffix = kind === "vocals" ? "人声" : "伴奏";
        const metadata = {
          title: `${parent.title}（${suffix}）`,
          artist: parent.artist,
          album: parent.metadata?.album || "",
        };
        const job: Job = {
          id: randomUUID(),
          title: metadata.title,
          artist: metadata.artist,
          metadata,
          naming: organization.naming,
          platform: parent.platform,
          sourceId: parent.sourceId,
          completeness: parent.completeness,
          parentJobId: parent.id,
          kind,
          format: "wav",
          status: "processing",
          progress: 1,
          message: "正在本机分离人声与伴奏，可能需要几分钟。",
          createdAt: new Date().toISOString(),
          outputDir: destination,
        };
        deps.save(job);
        deps.controllers.set(job.id, controller);
        return job;
      });
      separationBusy = true;
      deps.incActive();
      const scratch = path.join(deps.temp, `separate-${randomUUID()}`);
      const task = (async () => {
        try {
          if ((await checksum(source)) !== parent.checksum) {
            throw new Error("原文件内容已改变，请重新导入后分离。");
          }
          const outputs = await separate(source, scratch, controller.signal);
          for (const job of stems) {
            controller.signal.throwIfAborted();
            const file = outputs[job.kind as "vocals" | "instrumental"];
            const info = await probe(file, controller.signal);
            if (
              !info.duration ||
              info.size < 100 ||
              (parent.duration && Math.abs(info.duration - parent.duration) > 1)
            ) {
              throw new Error("分离结果时长或音轨不完整。");
            }
            const digest = await checksum(file);
            const saved = await publishAudio(
              file,
              destination,
              outputTitle(job.metadata!, job.naming!),
              job.id,
              "wav",
              controller.signal,
              undefined,
              true,
              (candidate) =>
                deps.prepareOutput(job.id, {
                  ...candidate,
                  checksum: digest,
                  size: info.size,
                  duration: info.duration,
                }),
            );
            deps.patch(job, {
              status: "completed",
              message: "分离音轨已保存",
              progress: 100,
              ...saved,
              checksum: digest,
              size: info.size,
              duration: info.duration,
              completedAt: new Date().toISOString(),
            });
          }
        } catch (error) {
          for (const job of stems) {
            if (job.status !== "completed") {
              if (deps.isClosing() && controller.signal.aborted && job.status !== "cancelled") {
                deps.interruptedAudio(job);
              } else {
                deps.patch(job, {
                  status: controller.signal.aborted ? "cancelled" : "failed",
                  message: controller.signal.aborted ? "分离已取消。" : deps.readableError(error),
                });
              }
            }
          }
        } finally {
          await removeTemporary(scratch, true);
          for (const job of stems) deps.controllers.delete(job.id);
        }
      })()
        .catch((error) => {
          for (const job of stems) deps.failBackgroundAudio(job, error);
        })
        .finally(() => {
          separationBusy = false;
          deps.decActive();
          deps.running.delete(task);
          deps.events?.emit("queue");
          deps.drain();
        });
      deps.running.add(task);
      deps.events?.emit("queue");
      res.status(202).json({ jobs: stems.map(deps.publicJob) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/jobs/:id/cancel", (req, res) => {
    const j = deps.jobs.get(String(req.params.id));
    if (!j) return res.status(404).json({ error: "任务不存在。" });
    if (["completed", "failed", "cancelled"].includes(j.status) && !j.interrupted) {
      return res.json(deps.publicJob(j));
    }
    const c = deps.controllers.get(j.id);
    if (c) {
      c.abort();
      for (const [id, controller] of deps.controllers) {
        const task = deps.jobs.get(id);
        if (controller === c && task && task.status !== "completed") {
          deps.patch(task, {
            status: "cancelled",
            interrupted: undefined,
            needsReview: undefined,
            message: "任务已取消",
          });
        }
      }
    } else {
      const index = deps.queue.findIndex((item) => item.job.id === j.id);
      if (index >= 0) {
        const [item] = deps.queue.splice(index, 1);
        void deps.releaseUpload(item.plan);
      }
      deps.patch(j, {
        status: "cancelled",
        interrupted: undefined,
        needsReview: undefined,
        message: "任务已取消",
      });
    }
    res.json({ ok: true });
  });

  router.get("/api/jobs/:id/file", (req, res) => {
    const j = deps.jobs.get(String(req.params.id));
    const file = j && jobFile(j, deps.legacyOutput);
    if (j?.status !== "completed" || !j.filename || !file || !existsSync(file)) {
      return res.status(404).json({ error: "文件不存在，请重新下载。" });
    }
    res.download(file, j.filename);
  });

  router.get("/api/jobs/:id/audio", (req, res) => {
    const j = deps.jobs.get(String(req.params.id));
    const file = j && jobFile(j, deps.legacyOutput);
    if (j?.status !== "completed" || !file || !existsSync(file)) {
      return res.sendStatus(404);
    }
    res.sendFile(file);
  });

  router.post("/api/jobs/:id/reveal", async (req, res, next) => {
    const j = deps.jobs.get(String(req.params.id));
    const file = j && jobFile(j, deps.legacyOutput);
    if (j?.status !== "completed" || !j.filename || !file || !existsSync(file)) {
      return res.status(404).json({ error: "文件已移走或删除，请检查保存目录。" });
    }
    try {
      if (parentPort) await desktopOpenPath("reveal", file);
      else if (process.platform === "darwin") await run("open", ["-R", file]);
      else if (process.platform === "win32") await run("explorer", ["/select,", file]);
      else await run("xdg-open", [path.dirname(file)]);
      res.json({ ok: true });
    } catch {
      next(new Error("未能打开文件夹，请在设置中查看保存位置。"));
    }
  });

  router.post("/api/jobs/:id/open-folder", async (req, res, next) => {
    const job = deps.jobs.get(String(req.params.id));
    if (!job) return res.status(404).json({ error: "任务不存在。" });
    try {
      await deps.openFolder(job.outputDir || deps.legacyOutput);
      res.json({ ok: true });
    } catch (e) {
      next(e);
    }
  });

  return router;
}
