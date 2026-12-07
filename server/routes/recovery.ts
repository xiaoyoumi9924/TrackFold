import { Router } from "express";
import type { Job, RecoveryItem, Resource, VideoTask } from "../../shared/types.ts";
import type { Plan } from "../providers.ts";
import { existingDirectory } from "../storage.ts";
import type { VideoQueue } from "../video-queue.ts";

export interface RecoveryRouterDeps {
  jobs: Map<string, Job>;
  videoQueue: VideoQueue;
  retryLocks: Set<string>;
  plans: Map<string, Plan>;
  claimedUploads: Map<string, Plan>;
  legacyOutput: string;
  isClosing: () => boolean;
  audioRecovery: (job: Job) => RecoveryItem | undefined;
  videoRecovery: (task: VideoTask) => RecoveryItem | undefined;
  resumeAudio: (job: Job) => Promise<void>;
  retryVideo: (id: string) => Promise<VideoTask>;
  readableError: (error: unknown) => string;
  withRetryLock: <T>(id: string, action: () => Promise<T>) => Promise<T>;
  claimUpload: (plan: Plan) => void;
  releaseUpload: (plan: Plan, keepAvailable?: boolean) => Promise<void>;
  restoreAudioOutput: (job: Job) => Promise<boolean>;
  queueRecovered: (job: Job, plan: Plan, choice: string) => void;
  readAudioSource: (job: Job) => Promise<Plan>;
  register: (plan: Plan) => Resource;
  publicJob: (job: Job) => Job & { fileExists: boolean };
}

export function createRecoveryRouter(deps: RecoveryRouterDeps) {
  const router = Router();

  router.get("/api/recovery", (_, res) =>
    res.json(
      [
        ...[...deps.jobs.values()].reverse().map(deps.audioRecovery),
        ...[...deps.videoQueue.tasks.values()].reverse().map(deps.videoRecovery),
      ].filter((item) => item && !deps.retryLocks.has(item.id)),
    ),
  );

  router.post("/api/recovery/resume", async (req, res, next) => {
    try {
      const ids = req.body?.ids;
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 20 ||
        ids.some((id) => typeof id !== "string") ||
        new Set(ids).size !== ids.length
      ) {
        throw new Error("请选择 1 至 20 项待恢复任务。");
      }
      const results: { id: string; title: string; message?: string }[] = [];
      for (const id of ids) {
        if (deps.isClosing()) break;
        const job = deps.jobs.get(id);
        const video = deps.videoQueue.tasks.get(id);
        const title = job?.title || video?.title || "视频";
        try {
          if (job && deps.audioRecovery(job)?.action === "resume") {
            await deps.resumeAudio(job);
          } else if (video && deps.videoRecovery(video)?.action === "resume") {
            await deps.retryVideo(id);
          } else {
            throw new Error("任务状态已变化，请按当前提示处理。");
          }
          results.push({ id, title });
        } catch (error) {
          results.push({ id, title, message: deps.readableError(error) });
        }
      }
      res.json({ results });
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/recovery/:id/file", async (req, res, next) => {
    try {
      const job = deps.jobs.get(String(req.params.id));
      if (!job || deps.audioRecovery(job)?.action !== "file") {
        throw new Error("这条任务无需重新选择文件。");
      }
      await deps.withRetryLock(job.id, async () => {
        const token = String(req.body?.token);
        if (deps.claimedUploads.has(token)) {
          throw Object.assign(new Error("该文件已加入其他任务，请重新选择原文件。"), { status: 409 });
        }
        const plan = deps.plans.get(token);
        if (!plan?.inputFile || plan.resource.platform !== "local" || plan.resource.sourceId !== job.sourceId) {
          throw new Error("所选文件和原文件内容不一致，请重新选择。");
        }
        deps.claimUpload(plan);
        let queued = false;
        try {
          if (await deps.restoreAudioOutput(job)) return;
          deps.queueRecovered(job, plan, "original");
          queued = true;
        } finally {
          if (!queued) await deps.releaseUpload(plan, job.status !== "completed");
        }
      });
      res.json(deps.publicJob(job));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/recovery/:id/source", async (req, res, next) => {
    try {
      const job = deps.jobs.get(String(req.params.id));
      if (!job || !deps.audioRecovery(job)?.canReviewSource) {
        throw new Error("这条任务无需重新确认资源。");
      }
      const plan = await deps.readAudioSource(job);
      if (plan.resource.sourceId !== job.sourceId) {
        throw new Error("平台返回了不同的来源，请重新添加链接。");
      }
      res.json(deps.register(plan));
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/recovery/:id/confirm", async (req, res, next) => {
    try {
      const job = deps.jobs.get(String(req.params.id));
      if (!job || !deps.audioRecovery(job)?.canReviewSource) {
        throw new Error("任务状态已变化，请刷新后再试。");
      }
      await deps.withRetryLock(job.id, async () => {
        if (await deps.restoreAudioOutput(job)) return;
        const plan = deps.plans.get(String(req.body?.token));
        const choice = plan?.resource.choices.find((item) => item.id === req.body?.choice);
        if (!plan || plan.resource.sourceId !== job.sourceId || plan.resource.platform !== job.platform || !choice) {
          throw new Error("解析结果已失效，请重新确认资源。");
        }
        if (plan.resource.completeness === "preview" && req.body?.allowPreview !== true) {
          throw new Error("当前只有试听片段，请明确选择保存试听。");
        }
        if (!["mp3", "m4a", "original"].includes(req.body?.format)) {
          throw new Error("请选择有效输出格式。");
        }
        existingDirectory(job.outputDir || deps.legacyOutput);
        Object.assign(job, {
          format: req.body.format,
          completeness: plan.resource.completeness,
          audioSource: plan.resource.audioSource,
          requiresFullAudio: undefined,
          selection: { quality: choice.quality, bitrate: choice.bitrate, format: choice.format },
        });
        deps.queueRecovered(job, plan, choice.id);
      });
      res.json(deps.publicJob(job));
    } catch (error) {
      next(error);
    }
  });

  return router;
}
