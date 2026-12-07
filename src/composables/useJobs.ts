import { computed, nextTick, ref, type Ref } from "vue";
import { canBatchRetry } from "../../shared/retry-policy";
import type { AudioQueueState, Job } from "../../shared/types";

export interface UseJobsOptions {
  jobs: Ref<Job[]>;
  api: (url: string, options?: RequestInit) => Promise<any>;
  post: (url: string, body?: any) => Promise<any>;
  toast: (message: string, duration?: number) => void;
  page: Ref<string>;
  mode: Ref<string>;
  playing: Ref<string>;
  playerAudio: Ref<HTMLAudioElement | null>;
  playbackIds: Ref<string[]>;
  libraryUpdating: Ref<boolean>;
  getJobsRevision: () => number;
  bumpJobsRevision: () => void;
  editClip: (job: Job, mode?: "clip" | "organize") => void;
  wakePolling: () => void;
}

export function useJobs(options: UseJobsOptions) {
  const queueState = ref<AudioQueueState | null>(null);
  const queueBusy = ref(false);
  let queueRevision = 0;

  const retryingJobs = ref(new Set<string>());
  const separating = ref(new Set<string>());
  const removingAudio = new Set<string>();

  const activeJobs = computed(() =>
    options.jobs.value.filter((j) => !["completed", "failed", "cancelled"].includes(j.status)),
  );
  const failedJobs = computed(() => options.jobs.value.filter((job) => job.status === "failed"));
  const recoverableJobs = computed(() => failedJobs.value.filter(canBatchRetry));
  const completeJobs = computed(() => options.jobs.value.filter((j) => j.status === "completed"));

  const bulkRetryBusy = ref(false);
  const bulkRetryMessage = ref("");
  const bulkRetryErrors = ref<{ id: string; title: string; message: string }[]>([]);

  async function refresh() {
    const revision = queueRevision;
    const jobRevision = options.getJobsRevision();
    const [jobResult, queueResult] = await Promise.allSettled([
      options.api("/api/jobs"),
      options.api("/api/queue"),
    ]);
    if (
      jobResult.status === "fulfilled" &&
      jobRevision === options.getJobsRevision() &&
      !options.libraryUpdating.value
    ) {
      options.jobs.value = jobResult.value;
    }
    if (queueResult.status === "fulfilled" && revision === queueRevision && !queueBusy.value) {
      queueState.value = queueResult.value;
    }
  }

  async function setQueuePaused(paused: boolean) {
    if (!queueState.value || queueState.value.paused === paused || queueBusy.value) return;
    queueBusy.value = true;
    queueRevision++;
    try {
      queueState.value = await options.post("/api/queue", { paused });
      queueRevision++;
      await refresh();
      options.wakePolling();
    } catch (e) {
      options.toast((e as Error).message);
    } finally {
      queueBusy.value = false;
    }
  }

  async function retryFailedJobs() {
    if (bulkRetryBusy.value || queueState.value?.paused || !recoverableJobs.value.length) return;
    const selected = recoverableJobs.value.slice(0, 20);
    bulkRetryBusy.value = true;
    bulkRetryMessage.value = "";
    bulkRetryErrors.value = [];
    try {
      const data: { results: { id: string; status: "started" | "skipped" | "failed"; message: string }[] } =
        await options.post("/api/jobs/retry-failed", { ids: selected.map((job) => job.id) });
      const count = (status: string) => data.results.filter((item) => item.status === status).length;
      bulkRetryMessage.value = `已重新发起 ${count("started")} 项，未能重新发起 ${count("failed")} 项，状态变化或暂停而跳过 ${count("skipped")} 项。结果以任务状态为准。`;
      bulkRetryErrors.value = data.results
        .filter((item) => item.status !== "started")
        .map((item) => ({
          id: item.id,
          title: selected.find((job) => job.id === item.id)?.title || "任务",
          message: item.message,
        }));
      await refresh();
      options.wakePolling();
    } catch (error) {
      bulkRetryMessage.value = (error as Error).message;
      await refresh();
    } finally {
      bulkRetryBusy.value = false;
    }
  }

  async function removeAudio(job: Job) {
    if (removingAudio.has(job.id)) return;
    removingAudio.add(job.id);
    try {
      await options.post(`/api/jobs/${encodeURIComponent(job.id)}/remove`);
      if (options.playing.value === job.id) {
        options.playerAudio.value?.pause();
        options.playing.value = "";
      }
      options.bumpJobsRevision();
      options.jobs.value = options.jobs.value.filter((item) => item.id !== job.id);
      options.playbackIds.value = options.playbackIds.value.filter((id) => id !== job.id);
      await refresh();
      options.toast("已移除记录，音频文件仍在原处。");
    } catch (error) {
      options.toast((error as Error).message, 9000);
    } finally {
      removingAudio.delete(job.id);
    }
  }

  async function separateJob(job: Job, kind?: "vocals" | "instrumental") {
    if (separating.value.has(job.id)) return;
    separating.value.add(job.id);
    try {
      await options.post(`/api/jobs/${job.id}/separate`, kind ? { kind } : {});
      options.toast("正在本机分离人声和伴奏，可在任务列表查看。");
      await refresh();
      options.wakePolling();
    } catch (e) {
      options.toast((e as Error).message);
    } finally {
      separating.value.delete(job.id);
    }
  }

  async function retry(job: Job) {
    if (retryingJobs.value.has(job.id)) return;
    if (job.interrupted) {
      options.page.value = "tasks";
      await nextTick();
      document.getElementById("task-recovery-title")?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (job.parentJobId) {
      const parent = options.jobs.value.find((item) => item.id === job.parentJobId);
      if (parent && parent.fileExists !== false) {
        if (job.kind === "vocals" || job.kind === "instrumental") await separateJob(parent, job.kind);
        else if (job.kind === "normalized") options.toast("这条旧任务的音量处理功能已移除。");
        else options.editClip(parent, job.kind === "organized" ? "organize" : "clip");
      } else {
        options.toast("原音频已移走，请先重新定位原文件再处理。");
      }
      return;
    }
    if (job.platform === "local") {
      options.page.value = "workspace";
      options.mode.value = "file";
      options.toast("请重新选择本地文件。");
      return;
    }
    try {
      retryingJobs.value.add(job.id);
      options.toast("正在重新获取资源…");
      await options.post(`/api/jobs/${job.id}/retry`);
      await refresh();
      options.wakePolling();
    } catch (e) {
      options.toast((e as Error).message);
    } finally {
      retryingJobs.value.delete(job.id);
    }
  }

  async function cancel(id: string) {
    try {
      await options.post(`/api/jobs/${id}/cancel`);
      await refresh();
    } catch (e) {
      options.toast((e as Error).message);
    }
  }

  async function clearTaskRecords(ids: string[]) {
    options.bumpJobsRevision();
    try {
      const result: { removed: number } = await options.post("/api/jobs/clear-incomplete", { ids });
      options.bumpJobsRevision();
      const cleared = new Set(ids);
      options.jobs.value = options.jobs.value.filter((job) => !cleared.has(job.id));
      options.toast(`已移除 ${result.removed} 条任务记录。`);
    } finally {
      await refresh();
    }
  }

  async function revealJob(job: Job) {
    try {
      await options.post(`/api/jobs/${job.id}/reveal`);
    } catch (e) {
      options.toast((e as Error).message);
      await refresh();
    }
  }

  async function openJobFolder(job: Job) {
    try {
      await options.post(`/api/jobs/${job.id}/open-folder`);
    } catch (e) {
      options.toast((e as Error).message);
    }
  }

  return {
    queueState,
    queueBusy,
    retryingJobs,
    separating,
    activeJobs,
    failedJobs,
    recoverableJobs,
    completeJobs,
    bulkRetryBusy,
    bulkRetryMessage,
    bulkRetryErrors,
    refresh,
    setQueuePaused,
    retryFailedJobs,
    removeAudio,
    separateJob,
    retry,
    cancel,
    clearTaskRecords,
    revealJob,
    openJobFolder,
  };
}
