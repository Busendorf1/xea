export const isVideoUrl = (url?: string | null): boolean => {
  if (!url) return false;
  const cleanUrl = url.split("?")[0].split("#")[0].toLowerCase();
  return (
    /\.(mp4|webm|mov|avi|m3u8|m4v|ogv|mkv)$/i.test(cleanUrl) ||
    url.includes("/video/upload/") ||
    url.includes("/ads_videos/") ||
    url.includes("/storage/v1/object/public/ads/video") ||
    url.includes(".m3u8")
  );
};

// Global in-memory aspect ratio cache to preserve exact media dimensions across virtual scroll recycling
export const mediaAspectRatioCache = new Map<string, number>();

if (typeof window !== "undefined") {
  try {
    const saved = sessionStorage.getItem("xea_media_aspect_ratios");
    if (saved) {
      const parsed = JSON.parse(saved);
      Object.entries(parsed).forEach(([k, v]) => {
        if (typeof v === "number" && !isNaN(v)) {
          mediaAspectRatioCache.set(k, v);
        }
      });
    }
  } catch {}
}

export const saveRatioToCache = (url: string, ratio: number) => {
  if (!url || !ratio || isNaN(ratio)) return;
  mediaAspectRatioCache.set(url, ratio);
  if (typeof window !== "undefined") {
    try {
      const saved = sessionStorage.getItem("xea_media_aspect_ratios");
      const parsed = saved ? JSON.parse(saved) : {};
      parsed[url] = ratio;
      const keys = Object.keys(parsed);
      if (keys.length > 150) {
        delete parsed[keys[0]];
      }
      sessionStorage.setItem("xea_media_aspect_ratios", JSON.stringify(parsed));
    } catch {}
  }
};

export function clampMediaAspectRatio(width: number, height: number): number | null {
  if (width > 0 && height > 0) {
    return Math.min(Math.max(width / height, 0.5625), 1.91);
  }
  return null;
}

export function formatVideoTime(seconds: number): string {
  if (isNaN(seconds) || seconds <= 0) return "0:00";
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function isDocumentFullscreen(): boolean {
  if (typeof document === "undefined") return false;
  const doc = document as any;
  return Boolean(
    document.fullscreenElement ||
      doc.webkitFullscreenElement ||
      doc.mozFullScreenElement ||
      doc.msFullscreenElement
  );
}

export function toggleVideoElementFullscreen(
  video: HTMLVideoElement,
  onStateChange: (fullscreen: boolean) => void
): void {
  const doc = document as any;
  const vid = video as any;
  if (isDocumentFullscreen()) {
    if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if (doc.webkitExitFullscreen) {
      doc.webkitExitFullscreen();
    } else if (doc.mozCancelFullScreen) {
      doc.mozCancelFullScreen();
    } else if (doc.msExitFullscreen) {
      doc.msExitFullscreen();
    }
    onStateChange(false);
    return;
  }

  if (video.requestFullscreen) {
    video.requestFullscreen().catch(() => {
      if (vid.webkitEnterFullscreen) {
        vid.webkitEnterFullscreen();
        onStateChange(true);
      }
    });
    onStateChange(true);
  } else if (vid.webkitEnterFullscreen) {
    vid.webkitEnterFullscreen();
    onStateChange(true);
  } else if (vid.msRequestFullscreen) {
    vid.msRequestFullscreen();
    onStateChange(true);
  }
}
