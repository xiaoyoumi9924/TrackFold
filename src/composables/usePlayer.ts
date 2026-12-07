import { ref, computed, watch, onUnmounted, type Ref } from "vue";
import type { Job } from "../../shared/types";

export type RepeatMode = "off" | "all" | "one";

export function usePlayer(options: {
  jobs: Ref<Job[]>;
  toast: (message: string, duration?: number) => void;
  confirmPlaybackStopped: () => void;
  onShutdownVideoClear: () => void;
}) {
  const { jobs, toast, confirmPlaybackStopped, onShutdownVideoClear } = options;

  const playing = ref("");
  const playerAudio = ref<HTMLAudioElement | null>(null);
  const playerPaused = ref(true);
  const playbackList = ref(false);
  const queuePopover = ref<HTMLElement>();
  const playbackIds = ref<string[]>([]);

  const storedRepeat = localStorage.getItem("shiyin-repeat");
  const repeatMode = ref<RepeatMode>(storedRepeat === "all" || storedRepeat === "one" ? storedRepeat : "off");
  const repeatLabel = computed(() => ({ off: "顺序播放", all: "列表循环", one: "单曲循环" })[repeatMode.value]);
  const repeatNotice = ref("");
  let repeatNoticeTimer: ReturnType<typeof setTimeout> | undefined;

  function cycleRepeat() {
    repeatMode.value = ({ off: "all", all: "one", one: "off" } as const)[repeatMode.value];
    localStorage.setItem("shiyin-repeat", repeatMode.value);
    repeatNotice.value = repeatLabel.value;
    clearTimeout(repeatNoticeTimer);
    repeatNoticeTimer = setTimeout(() => { repeatNotice.value = ""; }, 2000);
  }

  const playerPosition = ref(0);
  const playerDuration = ref(0);
  const storedVolume = localStorage.getItem("shiyin-player-volume");
  const parsedVolume = storedVolume === null ? 1 : Number(storedVolume);
  const playerVolume = ref(Number.isFinite(parsedVolume) ? Math.min(1, Math.max(0, parsedVolume)) : 1);
  const playerMuted = ref(false);

  const playerJob = computed(() => jobs.value.find(job => job.id === playing.value));
  const availableAudio = computed(() => jobs.value.filter(job => job.status === "completed" && job.fileExists !== false));
  const playableJobs = computed(() => {
    const byId = new Map(availableAudio.value.map(job => [job.id, job]));
    return playbackIds.value.flatMap(id => {
      const job = byId.get(id);
      return job ? [job] : [];
    });
  });

  function enqueueAudio(job: Job, feedback = true) {
    if (job.status !== "completed" || job.fileExists === false) return;
    if (playbackIds.value.includes(job.id)) {
      if (feedback) toast("歌曲已在播放队列中。");
      return;
    }
    playbackIds.value.push(job.id);
    if (feedback) toast("已加入播放队列。");
  }

  function removeFromQueue(job: Job) {
    const index = playableJobs.value.findIndex(item => item.id === job.id);
    const next = playableJobs.value[index + 1] ?? playableJobs.value[index - 1];
    playbackIds.value = playbackIds.value.filter(id => id !== job.id);
    if (playing.value !== job.id) return;
    const wasPlaying = !!playerAudio.value && !playerAudio.value.paused;
    playerAudio.value?.pause();
    playing.value = wasPlaying ? (next?.id ?? "") : "";
  }

  function playLibrary(list: Job[], start?: string) {
    if (!list.length) return;
    playbackIds.value = [...new Set(list.map(job => job.id))];
    const first = start || list[0].id;
    if (playing.value === first && playerAudio.value) {
      if (start) togglePlayer();
      else {
        playerAudio.value.currentTime = 0;
        void playerAudio.value.play().catch(() => toast("无法播放该音频，请检查文件是否存在。"));
      }
    } else playing.value = first;
  }

  function playSingle(job: Job) {
    enqueueAudio(job, false);
    if (playing.value === job.id) togglePlayer();
    else playing.value = job.id;
  }

  function finishPlayerTrack() {
    const list = playableJobs.value;
    const index = list.findIndex(job => job.id === playing.value);
    const next = repeatMode.value === "one" && index >= 0 ? list[index]
      : list[index + 1] ?? (repeatMode.value === "all" ? list[0] : undefined);
    if (next && playing.value !== next.id) {
      playing.value = next.id;
      return;
    }
    playerPaused.value = true;
    if (playerAudio.value) {
      playerAudio.value.currentTime = 0;
      if (next) void playerAudio.value.play().catch(() => toast("无法播放该音频，请检查文件是否存在。"));
    }
    playerPosition.value = 0;
  }

  watch(playing, () => { playerPosition.value = 0; playerDuration.value = 0; playerPaused.value = true; });
  watch(playerJob, job => {
    if (playing.value && (!job || job.fileExists === false)) {
      playbackIds.value = playbackIds.value.filter(id => id !== playing.value);
      playing.value = "";
    }
  });

  function playerMove(direction: number) {
    const list = playableJobs.value;
    if (!list.length) return;
    const index = list.findIndex(job => job.id === playing.value);
    const next = index === -1 ? (direction < 0 ? list.length - 1 : 0) : (index + direction + list.length) % list.length;
    playing.value = list[next].id;
  }

  function togglePlayer() {
    const audio = playerAudio.value;
    if (!audio) { if (playableJobs.value.length) playing.value = playableJobs.value[0].id; return; }
    if (audio.paused) {
      if (audio.error) audio.load();
      void audio.play().catch(() => toast("无法播放该音频，请检查文件是否存在。"));
    } else audio.pause();
  }

  function seekPlayer(event: Event) {
    if (playerAudio.value) playerAudio.value.currentTime = Number((event.target as HTMLInputElement).value);
  }

  function applyPlayerSound() {
    if (!playerAudio.value) return;
    playerAudio.value.volume = playerVolume.value;
    playerAudio.value.muted = playerMuted.value;
  }

  function changePlayerVolume(event: Event) {
    playerVolume.value = Number((event.target as HTMLInputElement).value);
    localStorage.setItem("shiyin-player-volume", String(playerVolume.value));
    playerMuted.value = false;
    applyPlayerSound();
  }

  function toggleMute() {
    if (playerVolume.value === 0) {
      playerVolume.value = 0.5;
      localStorage.setItem("shiyin-player-volume", "0.5");
      playerMuted.value = false;
    } else playerMuted.value = !playerMuted.value;
    applyPlayerSound();
  }

  function closePlaybackList() {
    if (queuePopover.value?.matches(":popover-open")) queuePopover.value.hidePopover();
  }

  function syncPlaybackList(event: Event) {
    playbackList.value = (event.currentTarget as HTMLElement).matches(":popover-open");
  }

  function playerMetadata(event: Event) {
    playerDuration.value = (event.target as HTMLAudioElement).duration;
    applyPlayerSound();
  }

  function pauseForPreview() {
    playerAudio.value?.pause();
  }

  async function stopPlaybackForShutdown() {
    const active = Array.from(document.querySelectorAll<HTMLMediaElement>("audio, video")).filter(media => !media.paused);
    await Promise.all(active.map(media => new Promise<void>(resolve => {
      media.addEventListener("pause", () => resolve(), { once: true });
      media.pause();
    })));
    onShutdownVideoClear();
    confirmPlaybackStopped();
  }

  onUnmounted(() => {
    clearTimeout(repeatNoticeTimer);
  });

  return {
    playing,
    playerAudio,
    playerPaused,
    playbackList,
    queuePopover,
    playbackIds,
    repeatMode,
    repeatLabel,
    repeatNotice,
    cycleRepeat,
    playerPosition,
    playerDuration,
    playerVolume,
    playerMuted,
    playerJob,
    playableJobs,
    enqueueAudio,
    removeFromQueue,
    playLibrary,
    playSingle,
    finishPlayerTrack,
    playerMove,
    togglePlayer,
    seekPlayer,
    changePlayerVolume,
    toggleMute,
    closePlaybackList,
    syncPlaybackList,
    playerMetadata,
    pauseForPreview,
    stopPlaybackForShutdown,
  };
}
