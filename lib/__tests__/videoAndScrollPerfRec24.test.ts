import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const REPO_ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

type AnyFn = (...args: any[]) => any;

function createEventEmitterTarget() {
  const listeners = new Map<string, Array<{ fn: AnyFn; options?: any }>>();
  const addCalls: Array<{ type: string; fn: AnyFn; options?: any }> = [];
  const removeCalls: Array<{ type: string; fn: AnyFn }> = [];

  const target = {
    scrollTop: 0,
    addEventListener(type: string, fn: AnyFn, options?: any) {
      addCalls.push({ type, fn, options });
      const list = listeners.get(type) || [];
      list.push({ fn, options });
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: AnyFn) {
      removeCalls.push({ type, fn });
      const list = listeners.get(type) || [];
      listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn)
      );
    },
    dispatch(type: string, event: any = {}) {
      const list = [...(listeners.get(type) || [])];
      for (const entry of list) {
        if (entry.options?.once) {
          this.removeEventListener(type, entry.fn);
        }
        entry.fn(event);
      }
    },
    getCount(type?: string): number {
      if (type) return (listeners.get(type) || []).length;
      let total = 0;
      for (const list of listeners.values()) total += list.length;
      return total;
    },
    getListeners(type: string) {
      return [...(listeners.get(type) || [])];
    },
    addCalls,
    removeCalls,
  };

  return target;
}

function createHookHarness<TArgs extends any[], TResult>(
  fn: (...args: TArgs) => TResult,
  initialArgs: TArgs
) {
  const states: any[] = [];
  const refs: Array<{ current: any }> = [];
  const memos: Array<{ deps: any[] | undefined; value: any }> = [];
  const callbacks: Array<{ deps: any[] | undefined; fn: any }> = [];
  const effects: Array<{
    deps: any[] | undefined;
    effect: AnyFn;
    cleanup?: AnyFn;
    pending: boolean;
  }> = [];

  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let cbIdx = 0;
  let effectIdx = 0;
  let lastArgs = initialArgs;
  let lastResult!: TResult;

  const depsEqual = (a?: any[], b?: any[]) => {
    if (!a || !b || a.length !== b.length) return false;
    return a.every((v, i) => Object.is(v, b[i]));
  };

  const reactMock = {
    useState: (init: any) => {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof init === "function" ? init() : init;
      }
      const setState = (next: any) => {
        states[idx] = typeof next === "function" ? next(states[idx]) : next;
      };
      return [states[idx], setState];
    },
    useRef: (init: any) => {
      const idx = refIdx++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useMemo: (factory: AnyFn, deps?: any[]) => {
      const idx = memoIdx++;
      const prev = memos[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        memos[idx] = { deps, value: factory() };
      }
      return memos[idx].value;
    },
    useCallback: (cb: AnyFn, deps?: any[]) => {
      const idx = cbIdx++;
      const prev = callbacks[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        callbacks[idx] = { deps, fn: cb };
      }
      return callbacks[idx].fn;
    },
    useEffect: (effect: AnyFn, deps?: any[]) => {
      const idx = effectIdx++;
      const prev = effects[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        effects[idx] = { deps, effect, cleanup: prev?.cleanup, pending: true };
      }
    },
    useImperativeHandle: (ref: any, create: AnyFn) => {
      if (ref && typeof ref === "object") ref.current = create();
    },
    forwardRef: (render: AnyFn) => Object.assign(render, { render }),
    memo: (comp: any) => comp,
    createElement: React.createElement,
    Fragment: React.Fragment,
  };

  const runEffects = () => {
    for (const entry of effects) {
      if (entry.pending) {
        entry.pending = false;
        if (typeof entry.cleanup === "function") {
          entry.cleanup();
        }
        const maybeCleanup = entry.effect();
        entry.cleanup = typeof maybeCleanup === "function" ? maybeCleanup : undefined;
      }
    }
  };

  const render = (nextArgs?: TArgs, beforeEffects?: (result: TResult) => void): TResult => {
    if (nextArgs !== undefined) lastArgs = nextArgs;
    stateIdx = 0;
    refIdx = 0;
    memoIdx = 0;
    cbIdx = 0;
    effectIdx = 0;
    lastResult = fn(...lastArgs);
    if (beforeEffects) beforeEffects(lastResult);
    runEffects();
    return lastResult;
  };

  const unmount = () => {
    for (const entry of effects) {
      if (typeof entry.cleanup === "function") {
        entry.cleanup();
        entry.cleanup = undefined;
      }
    }
  };

  return {
    reactMock,
    render,
    unmount,
    getResult: () => lastResult,
  };
}

describe("Recommendation #24: Video playback, listener leaks & mobile scroll jank", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/utils/cdnUrl");
    vi.doUnmock("react");
    vi.doUnmock("hls.js");
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.unstubAllGlobals();
  });

  describe("1. lib/utils/cdnUrl.ts edge cases", () => {
    it("handles null/empty/non-string, blob/data/non-http, already-rewritten, and .m3u8 URLs safely", async () => {
      process.env.NEXT_ENABLE_MEDIA_PROXY = "true";
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
      const { toVercelCdnUrl } = await import("../utils/cdnUrl");

      // Empty / invalid inputs
      expect(toVercelCdnUrl(null)).toBe("");
      expect(toVercelCdnUrl(undefined)).toBe("");
      expect(toVercelCdnUrl("")).toBe("");
      expect(toVercelCdnUrl("   ")).toBe("");
      expect(toVercelCdnUrl(123 as any)).toBe("");

      // Non-http / local schemes stay untouched
      expect(toVercelCdnUrl("blob:https://paayh.com/abc-123")).toBe("blob:https://paayh.com/abc-123");
      expect(toVercelCdnUrl("data:video/mp4;base64,AAAA")).toBe("data:video/mp4;base64,AAAA");
      expect(toVercelCdnUrl("file:///tmp/video.mp4")).toBe("file:///tmp/video.mp4");
      expect(toVercelCdnUrl("javascript:alert(1)")).toBe("javascript:alert(1)");
      expect(toVercelCdnUrl("relative/clip.mp4")).toBe("relative/clip.mp4");

      // Already-rewritten CDN paths
      expect(toVercelCdnUrl("/api/media/ad-media/a.mp4")).toBe("/api/media/ad-media/a.mp4");
      expect(toVercelCdnUrl("/api/media/ad-media/a.mp4", "https://paayh.com///")).toBe(
        "https://paayh.com/api/media/ad-media/a.mp4"
      );
      expect(toVercelCdnUrl("/cdn/storage/ad-media/a.mp4")).toBe("/cdn/storage/ad-media/a.mp4");

      // HLS .m3u8 playlists stay direct so relative segment paths resolve properly
      const hlsUrl = "https://proj.supabase.co/storage/v1/object/public/ad-media/stream/master.m3u8?v=1";
      expect(toVercelCdnUrl(hlsUrl)).toBe(hlsUrl);
      expect(toVercelCdnUrl("/api/media/ad-media/stream.m3u8", "https://paayh.com")).toBe(
        "https://paayh.com/api/media/ad-media/stream.m3u8"
      );

      // MP4 URLs rewrite cleanly (case-insensitive origin check + generic supabase host)
      expect(
        toVercelCdnUrl("HTTPS://PROJ.supabase.co/storage/v1/object/public/ad-media/clip.mp4")
      ).toBe("/api/media/ad-media/clip.mp4");
      expect(
        toVercelCdnUrl("https://other.supabase.co/storage/v1/object/public/news/hl.mp4?v=2#t=1", "https://paayh.com")
      ).toBe("https://paayh.com/api/media/news/hl.mp4?v=2#t=1");

      // Origin/hostname spoofing & query-param embedding MUST NOT rewrite
      const spoofedQuery =
        "https://evil.example.com/proxy?next=https://proj.supabase.co/storage/v1/object/public/ad-media/a.mp4";
      expect(toVercelCdnUrl(spoofedQuery)).toBe(spoofedQuery);
      const spoofedSubdomain =
        "https://proj.supabase.co.evil.com/storage/v1/object/public/ad-media/a.mp4";
      expect(toVercelCdnUrl(spoofedSubdomain)).toBe(spoofedSubdomain);
      const spoofedGeneric =
        "https://attacker.example/x?u=https://other.supabase.co/storage/v1/object/public/a.mp4";
      expect(toVercelCdnUrl(spoofedGeneric)).toBe(spoofedGeneric);

      // Empty storage path MUST NOT produce broken "/api/media/"
      const emptyStoragePath = "https://proj.supabase.co/storage/v1/object/public/";
      expect(toVercelCdnUrl(emptyStoragePath)).toBe(emptyStoragePath);

      // When proxy flag is disabled, returns trimmed direct URL
      process.env.NEXT_ENABLE_MEDIA_PROXY = "false";
      expect(
        toVercelCdnUrl("  https://proj.supabase.co/storage/v1/object/public/ad-media/clip.mp4  ")
      ).toBe("https://proj.supabase.co/storage/v1/object/public/ad-media/clip.mp4");
    });
  });

  describe("2. collectNearbyVideoUrls normalization & post-normalization deduplication", () => {
    it("normalizes via toVercelCdnUrl, deduplicates raw vs CDN URLs, and skips .m3u8/blob/images/prewarmed", async () => {
      process.env.NEXT_ENABLE_MEDIA_PROXY = "true";
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
      const { collectNearbyVideoUrls } = await import("../../components/Feed/feedResponseHelpers");

      const rawVid1 = "https://proj.supabase.co/storage/v1/object/public/ad-media/v1.mp4";
      const cdnVid1 = "/api/media/ad-media/v1.mp4";
      const rawVid2 = "https://proj.supabase.co/storage/v1/object/public/ad-media/v2.mp4";
      const rawPrewarmed = "https://proj.supabase.co/storage/v1/object/public/ad-media/already.mp4";
      const cdnPrewarmed = "/api/media/ad-media/already.mp4";
      const hlsPlaylist = "https://proj.supabase.co/storage/v1/object/public/ad-media/s.m3u8?token=x";

      const feed: any[] = [
        { id: "0", ad_media: "https://proj.supabase.co/storage/v1/object/public/ad-media/img.jpg" },
        { id: "1", ad_media: rawVid1 }, // visible
        {
          id: "2",
          ad_media: `${rawVid1}, ${cdnVid1}, ${hlsPlaylist}, blob:https://paayh.com/x.mp4, data:video/mp4;base64,abc, file:///tmp/local.mp4, javascript:alert(1)/v.mp4, about:blank/v.mp4`,
        },
        { id: "3", ad_media: `${cdnPrewarmed}, ${rawPrewarmed}, ${rawVid2}` },
        { id: "4", ad_media: 12345 }, // malformed non-string ad_media
      ];

      // Already-warmed set contains cdnPrewarmed
      const prewarmed = new Set<string>([cdnPrewarmed]);
      const collected = collectNearbyVideoUrls(feed, 1, 1, prewarmed, 5);
      expect(collected).toEqual([cdnVid1, "/api/media/ad-media/v2.mp4"]);

      // Respects maxCount and maxCount <= 0
      expect(collectNearbyVideoUrls(feed, 1, 1, new Set(), 1)).toEqual([cdnVid1]);
      expect(collectNearbyVideoUrls(feed, 1, 1, new Set(), 0)).toEqual([]);
      expect(collectNearbyVideoUrls(feed, 1, 1, new Set(), -2)).toEqual([]);
    });
  });

  describe("3. HlsVideoPlayer window gesture listener cleanup & viewport gating", () => {
    it("cleans up, deduplicates, and guards window gesture listeners + enforces viewport gating", async () => {
      const mockWin = createEventEmitterTarget();
      const hlsInstances: any[] = [];
      const observerCallbacks: Array<{ cb: AnyFn; disconnect: ReturnType<typeof vi.fn>; observe: ReturnType<typeof vi.fn> }> = [];

      class MockHls {
        static Events = { MANIFEST_PARSED: "manifestParsed", ERROR: "error" };
        static isSupported = () => true;
        config: any;
        loadSource = vi.fn();
        attachMedia = vi.fn();
        startLoad = vi.fn();
        stopLoad = vi.fn();
        destroy = vi.fn();
        on = vi.fn();
        constructor(config: any) {
          this.config = config;
          hlsInstances.push(this);
        }
      }

      class MockIntersectionObserver {
        observe = vi.fn();
        disconnect = vi.fn();
        unobserve = vi.fn();
        constructor(cb: AnyFn) {
          observerCallbacks.push({ cb, disconnect: this.disconnect, observe: this.observe });
        }
      }

      vi.stubGlobal("window", mockWin);
      vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
      vi.doMock("hls.js", () => ({ default: MockHls }));
      vi.doMock("@/lib/utils/cdnUrl", () => ({ toVercelCdnUrl: (u: string) => u }));

      // --- Scenario A: Gesture listener deduplication, sibling cleanup, and unmount cleanup ---
      let rejectPlay!: (err: any) => void;
      const playMock = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectPlay = reject;
          })
      );
      const mockVideoDom: any = {
        canPlayType: () => "",
        paused: true,
        readyState: 2,
        src: "",
        currentSrc: "",
        muted: false,
        defaultMuted: false,
        volume: 1,
        playsInline: true,
        preload: "metadata",
        setAttribute: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        play: playMock,
        pause: vi.fn(() => {
          mockVideoDom.paused = true;
        }),
        load: vi.fn(),
      };

      const harnessA = createHookHarness(
        (props: any) => HlsPlayerComp(props, { current: null }),
        [{ src: "https://cdn.example.com/a.mp4", autoPlay: true, muted: false, isMuteLocked: true }]
      );

      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return {
          ...actual,
          default: { ...actual, ...harnessA.reactMock },
          ...harnessA.reactMock,
        };
      });

      const modA = await import("../../components/ui/HlsVideoPlayer");
      const HlsPlayerComp = (modA.default as any).render || modA.default;

      // Initial render attaches ref
      const vnode1 = harnessA.render();
      expect(vnode1.props.controls).toBe(false);
      expect(vnode1.props.disablePictureInPicture).toBe(true);
      expect(vnode1.props.controlsList).toBe("nodownload nofullscreen noremoteplayback noplaybackrate");
      vnode1.props.ref.current = mockVideoDom;
      // Trigger source change so effect runs with DOM ref attached
      harnessA.render([{ src: "https://cdn.example.com/a2.mp4", autoPlay: true, muted: false, isMuteLocked: true }]);
      expect(playMock).toHaveBeenCalledTimes(1);

      // Capture a stale reject before switching source to verify session token guards it
      const staleReject = rejectPlay;
      harnessA.render([{ src: "https://cdn.example.com/a2-new.mp4", autoPlay: true, muted: false, isMuteLocked: true }]);
      staleReject({ name: "NotAllowedError" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWin.getCount()).toBe(0);

      // Non-Error rejection (undefined/null) must not throw
      rejectPlay(undefined);
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWin.getCount()).toBe(0);

      // Trigger another play and reject with NotAllowedError -> registers pointerdown/touchstart/click with once+passive
      harnessA.render([{ src: "https://cdn.example.com/a2-err.mp4", autoPlay: true, muted: false, isMuteLocked: true }]);
      rejectPlay({ name: "NotAllowedError" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWin.getCount("pointerdown")).toBe(1);
      expect(mockWin.getCount("touchstart")).toBe(1);
      expect(mockWin.getCount("click")).toBe(1);
      for (const call of mockWin.addCalls) {
        expect(call.options).toEqual({ once: true, passive: true });
      }

      // Trigger another NotAllowedError on src change -> deduplicates, never stacks
      harnessA.render([{ src: "https://cdn.example.com/a3.mp4", autoPlay: true, muted: false, isMuteLocked: true }]);
      expect(mockWin.getCount()).toBe(0); // previous cleared on src change
      rejectPlay({ name: "NotAllowedError" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWin.getCount()).toBe(3);

      // Firing one gesture clears ALL sibling listeners
      mockWin.dispatch("pointerdown");
      expect(mockWin.getCount()).toBe(0);

      // Re-register muted fallback listeners (isMuteLocked=false), then unmount before gesture -> zero leaks
      harnessA.render([{ src: "https://cdn.example.com/a4.mp4", autoPlay: true, muted: true, isMuteLocked: false }]);
      rejectPlay({ name: "NotAllowedError" });
      await Promise.resolve();
      await Promise.resolve();
      // Fallback muted play also rejects -> registers touchstart/click/scroll
      rejectPlay({ name: "NotAllowedError" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWin.getCount("touchstart")).toBe(1);
      expect(mockWin.getCount("click")).toBe(1);
      expect(mockWin.getCount("scroll")).toBe(1);

      harnessA.unmount();
      expect(mockWin.getCount()).toBe(0);

      // --- Scenario B: Late play rejection after unmount never registers listeners ---
      vi.resetModules();
      vi.doMock("hls.js", () => ({ default: MockHls }));
      vi.doMock("@/lib/utils/cdnUrl", () => ({ toVercelCdnUrl: (u: string) => u }));
      let lateReject!: (err: any) => void;
      const latePlayMock = vi.fn(
        () => new Promise<void>((_res, rej) => { lateReject = rej; })
      );
      const lateVideoDom = { ...mockVideoDom, play: latePlayMock };
      const harnessB = createHookHarness(
        (props: any) => HlsPlayerB(props, { current: null }),
        [{ src: "https://cdn.example.com/b.mp4", autoPlay: true, isMuteLocked: true }]
      );
      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return { ...actual, default: { ...actual, ...harnessB.reactMock }, ...harnessB.reactMock };
      });
      const modB = await import("../../components/ui/HlsVideoPlayer");
      const HlsPlayerB = (modB.default as any).render || modB.default;
      const vb1 = harnessB.render();
      vb1.props.ref.current = lateVideoDom;
      harnessB.render([{ src: "https://cdn.example.com/b2.mp4", autoPlay: true, isMuteLocked: true }]);
      harnessB.unmount();
      lateReject({ name: "NotAllowedError" });
      await Promise.resolve();
      await Promise.resolve();
      expect(mockWin.getCount()).toBe(0);

      // --- Scenario C: viewportGated defers direct src & HLS startLoad until intersecting, pauses on exit, disconnects on unmount ---
      vi.resetModules();
      hlsInstances.length = 0;
      observerCallbacks.length = 0;
      vi.doMock("hls.js", () => ({ default: MockHls }));
      vi.doMock("@/lib/utils/cdnUrl", () => ({ toVercelCdnUrl: (u: string) => u }));
      const gatedPlay = vi.fn().mockResolvedValue(undefined);
      const gatedPause = vi.fn(() => { gatedVideoDom.paused = true; });
      const gatedVideoDom: any = {
        ...mockVideoDom,
        play: gatedPlay,
        pause: gatedPause,
        paused: true,
        preload: "none",
      };
      const harnessC = createHookHarness(
        (props: any) => HlsPlayerC(props, { current: null }),
        [{ src: "https://cdn.example.com/c.mp4", autoPlay: true, viewportGated: true, controls: true, preload: "none" }]
      );
      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return { ...actual, default: { ...actual, ...harnessC.reactMock }, ...harnessC.reactMock };
      });
      const modC = await import("../../components/ui/HlsVideoPlayer");
      const HlsPlayerC = (modC.default as any).render || modC.default;

      // Off-screen: attach ref before mount effects (matching React's commit phase)
      const vc1 = harnessC.render(undefined, (node) => {
        node.props.ref.current = gatedVideoDom;
      });
      expect(vc1.props.src).toBeUndefined();
      expect(vc1.props.controls).toBe(true);
      expect(vc1.props.disablePictureInPicture).toBe(false);
      expect(vc1.props.controlsList).toBeUndefined();
      expect(vc1.props.autoPlay).toBe(false);
      // Switch to HLS while still off-screen
      harnessC.render([{ src: "https://cdn.example.com/c.m3u8", autoPlay: true, viewportGated: true, controls: true, preload: "none" }]);
      expect(observerCallbacks.length).toBeGreaterThanOrEqual(1);
      expect(observerCallbacks[0].observe).toHaveBeenCalledWith(gatedVideoDom);
      expect(hlsInstances.length).toBe(1);
      expect(hlsInstances[0].config.autoStartLoad).toBe(false);
      expect(hlsInstances[0].startLoad).not.toHaveBeenCalled();
      expect(gatedPlay).not.toHaveBeenCalled();

      // Scroll into view -> starts HLS load & plays
      observerCallbacks[0].cb([{ isIntersecting: true }]);
      const vcIn = harnessC.render();
      expect(vcIn.props.autoPlay).toBe(true);
      expect(hlsInstances[0].startLoad).toHaveBeenCalledTimes(1);
      expect(gatedPlay).toHaveBeenCalledTimes(1);

      // Scroll back out of view -> pauses video AND calls hls.stopLoad() cleanly
      gatedVideoDom.paused = false;
      observerCallbacks[0].cb([{ isIntersecting: false }]);
      const vcOut = harnessC.render();
      expect(vcOut.props.autoPlay).toBe(false);
      expect(gatedPause).toHaveBeenCalledTimes(1);
      expect(hlsInstances[0].stopLoad).toHaveBeenCalledTimes(1);

      // Switch to direct MP4 while off-screen -> resets gating so new src is NOT eagerly set
      const vcNewOffscreen = harnessC.render([{ src: "https://cdn.example.com/c-next.mp4", autoPlay: true, viewportGated: true, controls: true, preload: "none" }]);
      expect(vcNewOffscreen.props.src).toBeUndefined();

      // Enter viewport -> MP4 src is now attached; exiting viewport KEEPS src attached (no flicker/re-download)
      observerCallbacks[0].cb([{ isIntersecting: true }]);
      const vcMp4In = harnessC.render();
      expect(vcMp4In.props.src).toBe("https://cdn.example.com/c-next.mp4#t=0.001");
      observerCallbacks[0].cb([{ isIntersecting: false }]);
      const vcMp4Out = harnessC.render();
      expect(vcMp4Out.props.src).toBe("https://cdn.example.com/c-next.mp4#t=0.001");
      expect(vcMp4Out.props.autoPlay).toBe(false);

      // Unmount disconnects IntersectionObserver
      harnessC.unmount();
      expect(observerCallbacks[0].disconnect).toHaveBeenCalledTimes(1);

      // --- Scenario D: Non-HLS, non-native fallbackSource attaches on viewport entry ---
      vi.resetModules();
      observerCallbacks.length = 0;
      class UnsupportedHls {
        static Events = { MANIFEST_PARSED: "manifestParsed", ERROR: "error" };
        static isSupported = () => false;
      }
      vi.doMock("hls.js", () => ({ default: UnsupportedHls }));
      vi.doMock("@/lib/utils/cdnUrl", () => ({ toVercelCdnUrl: (u: string) => u }));
      const fbVideoDom: any = {
        ...mockVideoDom,
        src: "",
        currentSrc: "",
        canPlayType: () => "",
        play: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn(),
        paused: true,
      };
      const harnessD = createHookHarness(
        (props: any) => HlsPlayerD(props, { current: null }),
        [{ src: "https://cdn.example.com/d.mp4", hlsSrc: "https://cdn.example.com/d.m3u8", autoPlay: true, viewportGated: true, preload: "none" }]
      );
      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return { ...actual, default: { ...actual, ...harnessD.reactMock }, ...harnessD.reactMock };
      });
      const modD = await import("../../components/ui/HlsVideoPlayer");
      const HlsPlayerD = (modD.default as any).render || modD.default;
      harnessD.render(undefined, (node) => { node.props.ref.current = fbVideoDom; });
      expect(fbVideoDom.src).toBe("");
      observerCallbacks[0].cb([{ isIntersecting: true }]);
      harnessD.render();
      expect(fbVideoDom.src).toBe("https://cdn.example.com/d.mp4#t=0.001");
      harnessD.unmount();
    });
  });

  describe("4. HighlightCard & Newsdisplay route videos through viewport-gated HlsVideoPlayer", () => {
    it("replaces raw <video> tags with viewport-gated HlsVideoPlayer + CDN URL normalization", () => {
      const hlCardSrc = readRepoFile("components/ui/HighlightCard.tsx");
      const newsSrc = readRepoFile("components/Newsdisplay/page.tsx");

      expect(hlCardSrc).not.toMatch(/<video\b/);
      expect(hlCardSrc).toContain("import HlsVideoPlayer from \"./HlsVideoPlayer\";");
      expect(hlCardSrc).toContain("toVercelCdnUrl");
      expect(hlCardSrc).toContain("viewportGated");
      expect(hlCardSrc).toContain("preload=\"none\"");

      expect(newsSrc).not.toMatch(/<video\b/);
      expect(newsSrc).toContain("import HlsVideoPlayer from \"../ui/HlsVideoPlayer\";");
      expect(newsSrc).toContain("toVercelCdnUrl");
      expect(newsSrc).toContain("viewportGated");
      expect(newsSrc).toContain("preload=\"none\"");
    });

    it("SSR renders video highlights via HlsVideoPlayer preserving controls, preload, and CDN rewriting", async () => {
      process.env.NEXT_ENABLE_MEDIA_PROXY = "true";
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";

      vi.doMock("hls.js", () => ({
        default: Object.assign(function MockHls() {}, {
          Events: { MANIFEST_PARSED: "manifestParsed", ERROR: "error" },
          isSupported: () => false,
        }),
      }));
      vi.doMock("@/components/ui/Avatar", () => ({ default: () => null }));
      vi.doMock("@/components/ui/VerifiedBadge", () => ({ default: () => null }));
      vi.doMock("@/components/ui/AdvertiserHoverCard", () => ({
        default: ({ children }: any) => children,
      }));
      vi.doMock("@/lib/utils/nextImageSafety", () => ({ isConfiguredNextImageSrc: () => true }));
      vi.doMock("next/image", () => ({ default: (props: any) => React.createElement("img", props) }));

      const { default: HighlightCard } = await import("../../components/ui/HighlightCard");
      const { default: NewsDisplay } = await import("../../components/Newsdisplay/page");

      const videoUrl = "https://proj.supabase.co/storage/v1/object/public/news/clip.mp4";

      const hlHtml = renderToStaticMarkup(
        React.createElement(HighlightCard, {
          ad: {
            id: "hl-vid-1",
            user_email: "pub@paayh.com",
            title: "Launch Clip",
            ad_content: "Watch our launch",
            ad_media: videoUrl,
            is_highlight: true,
          } as any,
          formatTimestamp: () => "now",
        })
      );
      expect(hlHtml).toContain("<video");
      // Viewport-gated SSR must omit src and autoplay so hydration matches and
      // the HTML pre-scanner never eagerly downloads off-screen videos.
      expect(hlHtml).not.toMatch(/\ssrc="/);
      expect(hlHtml).not.toMatch(/\sautoPlay/i);
      expect(hlHtml).toContain('preload="none"');
      expect(hlHtml).toContain("controls");
      expect(hlHtml).not.toContain("nofullscreen");
      expect(hlHtml).toContain('aria-label="Launch Clip"');

      const newsHtml = renderToStaticMarkup(
        React.createElement(NewsDisplay, {
          userInterest: ["Tech"],
          initialHighlights: [
            {
              id: "side-vid-1",
              user_email: "pub@paayh.com",
              title: "Sidebar Clip",
              content: "Watch sidebar clip",
              image_url: videoUrl,
              interest: "Tech",
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 86400_000).toISOString(),
            },
          ],
        })
      );
      expect(newsHtml).toContain("<video");
      expect(newsHtml).not.toMatch(/\ssrc="/);
      expect(newsHtml).not.toMatch(/\sautoPlay/i);
      expect(newsHtml).toContain('preload="none"');
      expect(newsHtml).toContain('aria-label="Sidebar Clip"');
      expect(newsHtml).toContain("nofullscreen");
      expect(newsHtml).not.toContain('controls=""');
    });
  });

  describe("5. useFeedPullToRefresh avoids blocking normal mobile scrolling", () => {
    it("registers no touchmove listener during normal scrolling, dynamically binds at top, handles pull-to-refresh & cleans up", async () => {
      const scrollEl = createEventEmitterTarget();
      const childEl = { parentElement: scrollEl } as any;
      const parentRef = { current: childEl };
      const onRefresh = vi.fn().mockResolvedValue(undefined);

      const harness = createHookHarness(
        (ref: any, cb: AnyFn) => useFeedPullToRefresh(ref, cb),
        [parentRef, onRefresh]
      );
      vi.doMock("react", async () => {
        const actual = await vi.importActual<typeof import("react")>("react");
        return { ...actual, default: { ...actual, ...harness.reactMock }, ...harness.reactMock };
      });
      const { useFeedPullToRefresh } = await import("../../components/Feed/useFeedPullToRefresh");

      harness.render();

      // At mount: zero touchmove listeners attached; touchstart/touchend/touchcancel are passive: true
      expect(scrollEl.getCount("touchmove")).toBe(0);
      expect(scrollEl.getListeners("touchstart")[0].options).toEqual({ passive: true });
      expect(scrollEl.getListeners("touchend")[0].options).toEqual({ passive: true });
      expect(scrollEl.getListeners("touchcancel")[0].options).toEqual({ passive: true });

      // Normal mid-feed scroll (scrollTop > 2): never attaches touchmove
      scrollEl.scrollTop = 400;
      scrollEl.dispatch("touchstart", { touches: [{ clientY: 300 }] });
      expect(scrollEl.getCount("touchmove")).toBe(0);
      scrollEl.dispatch("touchend");

      // Empty touches guard does not throw
      scrollEl.scrollTop = 0;
      expect(() => scrollEl.dispatch("touchstart", { touches: [] })).not.toThrow();
      expect(scrollEl.getCount("touchmove")).toBe(0);

      // Gesture starting at top, dragging UP into feed (deltaY < 0): detaches immediately
      scrollEl.scrollTop = 0;
      scrollEl.dispatch("touchstart", { touches: [{ clientY: 300 }] });
      expect(scrollEl.getCount("touchmove")).toBe(1);
      const preventUp = vi.fn();
      scrollEl.dispatch("touchmove", { touches: [{ clientY: 280 }], cancelable: true, preventDefault: preventUp });
      expect(preventUp).not.toHaveBeenCalled();
      expect(scrollEl.getCount("touchmove")).toBe(0);

      // Gesture starting at top, scrolling down mid-gesture (scrollTop > 2): detaches immediately
      scrollEl.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 200 }] });
      expect(scrollEl.getCount("touchmove")).toBe(1);
      scrollEl.scrollTop = 10;
      scrollEl.dispatch("touchmove", { touches: [{ clientX: 100, clientY: 240 }], cancelable: true, preventDefault: vi.fn() });
      expect(scrollEl.getCount("touchmove")).toBe(0);

      // Multi-touch (pinch-to-zoom) cancels pull and never calls preventDefault
      scrollEl.scrollTop = 0;
      scrollEl.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 100 }] });
      expect(scrollEl.getCount("touchmove")).toBe(1);
      const preventPinch = vi.fn();
      scrollEl.dispatch("touchmove", { touches: [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }], cancelable: true, preventDefault: preventPinch });
      expect(preventPinch).not.toHaveBeenCalled();
      expect(scrollEl.getCount("touchmove")).toBe(0);

      // Horizontal swipe (e.g., media carousel) cancels pull and never hijacks scroll
      scrollEl.scrollTop = 0;
      scrollEl.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 100 }] });
      expect(scrollEl.getCount("touchmove")).toBe(1);
      const preventHoriz = vi.fn();
      scrollEl.dispatch("touchmove", { touches: [{ clientX: 160, clientY: 112 }], cancelable: true, preventDefault: preventHoriz });
      expect(preventHoriz).not.toHaveBeenCalled();
      expect(scrollEl.getCount("touchmove")).toBe(0);

      // In-flight refresh lock survives re-render before state commits (no duplicate concurrent refresh)
      let resolveSlowRefresh!: () => void;
      const slowRefresh = vi.fn(() => new Promise<void>((res) => { resolveSlowRefresh = res; }));
      harness.render([parentRef, slowRefresh]);
      scrollEl.scrollTop = 0;
      scrollEl.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 100 }] });
      scrollEl.dispatch("touchmove", { touches: [{ clientX: 100, clientY: 260 }], cancelable: true, preventDefault: vi.fn() });
      scrollEl.dispatch("touchend");
      // Second pull immediately while first refresh promise is still pending (even before state commits)
      harness.render([parentRef, slowRefresh]);
      scrollEl.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 100 }] });
      expect(scrollEl.getCount("touchmove")).toBe(0);
      await Promise.resolve();
      await Promise.resolve();
      resolveSlowRefresh();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(slowRefresh).toHaveBeenCalledTimes(1);

      // Genuine pull-to-refresh at top: tracks pull, calls preventDefault, triggers onRefresh once
      harness.render([parentRef, onRefresh]);
      scrollEl.scrollTop = 0;
      scrollEl.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 100 }] });
      expect(scrollEl.getCount("touchmove")).toBe(1);
      const preventPull = vi.fn();
      scrollEl.dispatch("touchmove", { touches: [{ clientX: 100, clientY: 240 }], cancelable: true, preventDefault: preventPull });
      expect(preventPull).toHaveBeenCalledTimes(1);
      const pullingState = harness.render();
      expect(pullingState.pullDistance).toBeGreaterThanOrEqual(55);

      scrollEl.dispatch("touchend");
      expect(scrollEl.getCount("touchmove")).toBe(0);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(onRefresh).toHaveBeenCalledTimes(1);

      const settledState = harness.render();
      expect(settledState.isPullRefreshing).toBe(false);
      expect(settledState.pullDistance).toBe(0);

      // Rejected onRefresh resets refreshing state without stalling
      const failingRefresh = vi.fn().mockRejectedValue(new Error("network down"));
      harness.render([parentRef, failingRefresh]);
      scrollEl.scrollTop = 0;
      scrollEl.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 100 }] });
      scrollEl.dispatch("touchmove", { touches: [{ clientX: 100, clientY: 260 }], cancelable: true, preventDefault: vi.fn() });
      scrollEl.dispatch("touchend");
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(failingRefresh).toHaveBeenCalledTimes(1);
      expect(harness.render().isPullRefreshing).toBe(false);

      // Unmount cleans up all listeners including active touchmove and resets isActivelyPulling
      scrollEl.dispatch("touchstart", { touches: [{ clientX: 100, clientY: 100 }] });
      expect(scrollEl.getCount("touchmove")).toBe(1);
      harness.unmount();
      expect(scrollEl.getCount()).toBe(0);
      expect(harness.render().isActivelyPulling).toBe(false);
      harness.unmount();
    });
  });
});
