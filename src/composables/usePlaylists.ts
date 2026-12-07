import { computed, ref, type Ref } from "vue";
import type { Job } from "../../shared/types";

export interface UsePlaylistsOptions {
  jobs: Ref<Job[]>;
  api: (url: string, options?: RequestInit) => Promise<any>;
  post: (url: string, body?: any) => Promise<any>;
  toast: (message: string, duration?: number) => void;
  getJobsRevision: () => number;
  bumpJobsRevision: () => void;
}

export function groupKey(name: string) {
  return name.normalize("NFC").trim().toLocaleLowerCase("zh-CN");
}

export function usePlaylists(options: UsePlaylistsOptions) {
  const playlistNames = ref<string[]>([]);
  const libraryUpdating = ref(false);
  const groupJobIds = ref<string[] | null>(null);

  const allGroups = computed(() => {
    const names = new Map(playlistNames.value.map((name) => [groupKey(name), name]));
    for (const job of options.jobs.value) {
      if (job.status !== "completed") continue;
      for (const name of job.groups || []) {
        if (!names.has(groupKey(name))) names.set(groupKey(name), name);
      }
    }
    return [...names.values()];
  });

  const assignedGroups = computed(() => {
    const chosen = new Set(groupJobIds.value || []);
    const seen = new Map<string, string>();
    for (const job of options.jobs.value) {
      if (!chosen.has(job.id)) continue;
      for (const name of job.groups || []) {
        seen.set(groupKey(name), name);
      }
    }
    return [...seen.values()];
  });

  async function refreshPlaylists() {
    const revision = options.getJobsRevision();
    try {
      const result: { playlists?: string[] } = await options.api("/api/library/playlists");
      if (revision === options.getJobsRevision() && Array.isArray(result.playlists)) {
        playlistNames.value = result.playlists;
      }
    } catch (error) {
      options.toast((error as Error).message);
    }
  }

  async function updateLibrary(
    ids: string[],
    action: "favorite" | "add-group" | "remove-group",
    value: boolean | string,
  ) {
    if (libraryUpdating.value) throw new Error("正在整理音频，请稍候。");
    libraryUpdating.value = true;
    options.bumpJobsRevision();
    try {
      const result: { jobs: Job[]; playlists?: string[] } = await options.post("/api/library/organize", {
        ids,
        action,
        value,
      });
      options.bumpJobsRevision();
      const byId = new Map(result.jobs.map((job) => [job.id, job]));
      options.jobs.value = options.jobs.value.map((job) => byId.get(job.id) || job);
      if (result.playlists) playlistNames.value = result.playlists;
    } finally {
      options.bumpJobsRevision();
      libraryUpdating.value = false;
    }
  }

  async function toggleFavorite(job: Job) {
    try {
      await updateLibrary([job.id], "favorite", !job.favorite);
    } catch (e) {
      options.toast((e as Error).message);
    }
  }

  function groupChanged(message: string) {
    groupJobIds.value = null;
    options.toast(message);
  }

  async function renameOrCreatePlaylist(action: "create" | "rename" | "remove", name: string, newName?: string) {
    if (libraryUpdating.value) throw new Error("正在整理音频，请稍候。");
    libraryUpdating.value = true;
    options.bumpJobsRevision();
    try {
      const result: { playlists: string[]; jobs: Job[] } = await options.post("/api/library/playlists", {
        action,
        name,
        newName,
      });
      options.bumpJobsRevision();
      const updates = new Map(result.jobs.map((job) => [job.id, job]));
      options.jobs.value = options.jobs.value.map((job) => updates.get(job.id) || job);
      playlistNames.value = result.playlists;
    } finally {
      options.bumpJobsRevision();
      libraryUpdating.value = false;
    }
  }

  return {
    playlistNames,
    libraryUpdating,
    groupJobIds,
    allGroups,
    assignedGroups,
    refreshPlaylists,
    updateLibrary,
    toggleFavorite,
    groupChanged,
    renameOrCreatePlaylist,
  };
}
