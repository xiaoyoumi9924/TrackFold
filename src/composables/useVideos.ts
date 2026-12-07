import { ref } from "vue";
import type { AudioQueueState, VideoTask, VideoTaskAction } from "../../shared/types";

export function useVideos(options: {
  api: (url: string, init?: RequestInit) => Promise<any>;
  post: (url: string, body?: any) => Promise<any>;
  toast: (message: string, duration?: number) => void;
  pauseForPreview: () => void;
}) {
  const { api, post, toast, pauseForPreview } = options;

  const videos = ref<VideoTask[]>([]);
  const videoLoadError = ref("");
  const videoBusy = ref("");
  const playingVideo = ref<VideoTask | null>(null);
  const videoQueueState = ref<AudioQueueState | null>(null);
  const videoQueueBusy = ref(false);
  let videoQueueRevision = 0;
  let videoRefreshing = false;
  let videoRevision = 0;

  async function refreshVideos() {
    if (videoRefreshing) return;
    videoRefreshing = true;
    const revision = videoRevision;
    const queueRevision = videoQueueRevision;
    const queueRequest = api("/api/video/queue").then(data => {
      if (queueRevision === videoQueueRevision && !videoQueueBusy.value) videoQueueState.value = data;
    }).catch(() => {});
    try {
      const list = await api("/api/videos");
      if (!Array.isArray(list)) throw new Error("暂时无法读取视频任务。");
      if (revision === videoRevision) videos.value = list;
      videoLoadError.value = "";
    } catch (cause) { videoLoadError.value = (cause as Error).message; }
    finally { await queueRequest; videoRefreshing = false; }
  }

  async function setVideoQueuePaused(paused: boolean) {
    if (videoQueueBusy.value || !videoQueueState.value || videoQueueState.value.paused === paused) return;
    videoQueueBusy.value = true;
    videoQueueRevision++;
    try { videoQueueState.value = await post("/api/video/queue", { paused }); }
    catch (cause) { toast((cause as Error).message); }
    finally { videoQueueBusy.value = false; }
  }

  function updateVideoTask(task: VideoTask) {
    videoRevision++;
    const index = videos.value.findIndex(item => item.id === task.id);
    if (index < 0) videos.value = [task, ...videos.value];
    else videos.value = videos.value.map(item => item.id === task.id ? task : item);
  }

  async function videoAction(action: VideoTaskAction, task: VideoTask) {
    if (action === "play") {
      pauseForPreview();
      playingVideo.value = task;
      return;
    }
    if (videoBusy.value) return;
    videoBusy.value = task.id;
    try {
      const result = await post(`/api/video/${encodeURIComponent(task.id)}/${action}`);
      if (action === "relocate" && !result) return;
      if (action === "remove") {
        videoRevision++;
        videos.value = videos.value.filter(item => item.id !== task.id);
        if (playingVideo.value?.id === task.id) playingVideo.value = null;
        toast("已移除记录，视频文件仍在原处。");
      } else if (action !== "open-folder") updateVideoTask(result as VideoTask);
    } catch (cause) { toast((cause as Error).message); }
    finally { videoBusy.value = ""; }
  }

  return {
    videos,
    videoLoadError,
    videoBusy,
    playingVideo,
    videoQueueState,
    videoQueueBusy,
    refreshVideos,
    setVideoQueuePaused,
    updateVideoTask,
    videoAction,
  };
}
