import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { describe, it, expect, vi } from "vitest";
import {
  BOOKMARK_NUDGE_DAY_MS,
  BOOKMARK_NUDGE_MIN_SPACING_MS,
  computeBookmarkNudgeSpacingMs,
  createEmptyBookmarkNudgeState,
  markBookmarkNudgeShown,
  pruneBookmarkNudgeState,
  selectDueBookmarkNudge,
  type BookmarkNudgeItem,
} from "@/lib/bookmarks/bookmarkNudgeScheduler";

const REPO_ROOT = path.resolve(__dirname, "../..");

function makeItem(id: string, overrides?: Partial<BookmarkNudgeItem>): BookmarkNudgeItem {
  return {
    id,
    brandName: `Brand ${id}`,
    avatarUrl: null,
    previewText: `Offer ${id}`,
    hasPinnedComment: false,
    pinnedCommentAt: null,
    bookmarkedAt: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

describe("In-Feed Bookmark Re-Surface Nudge Scheduler & Wiring", () => {
  it("spaces nudges evenly within 24 hours with a 1-hour floor", () => {
    expect(computeBookmarkNudgeSpacingMs(1)).toBe(BOOKMARK_NUDGE_DAY_MS);
    expect(computeBookmarkNudgeSpacingMs(2)).toBe(BOOKMARK_NUDGE_DAY_MS / 2);
    expect(computeBookmarkNudgeSpacingMs(4)).toBe(BOOKMARK_NUDGE_DAY_MS / 4);
    expect(computeBookmarkNudgeSpacingMs(8)).toBe(BOOKMARK_NUDGE_DAY_MS / 8);
    expect(computeBookmarkNudgeSpacingMs(24)).toBe(BOOKMARK_NUDGE_DAY_MS / 24);
    expect(computeBookmarkNudgeSpacingMs(50)).toBe(BOOKMARK_NUDGE_MIN_SPACING_MS);
  });

  it("shows each bookmark at most once per 24h and respects even spacing across the saved list", () => {
    const t0 = Date.UTC(2026, 11, 23, 0, 0, 0);
    const items = [
      makeItem("a"),
      makeItem("b", { hasPinnedComment: true, pinnedCommentAt: "2026-12-22T12:00:00.000Z" }),
    ];
    let state = createEmptyBookmarkNudgeState();

    // Tie-break: item with pinned advertiser comment surfaces first
    const first = selectDueBookmarkNudge(items, state, items.length, t0);
    expect(first?.id).toBe("b");
    state = markBookmarkNudgeShown(state, "b", t0);

    // 11h later (< 12h even spacing for 2 items) -> suppressed
    expect(selectDueBookmarkNudge(items, state, items.length, t0 + 11 * 3600_000)).toBeNull();

    // 12h later -> item "a" is due (while "b" is still inside 24h cooldown)
    const second = selectDueBookmarkNudge(items, state, items.length, t0 + 12 * 3600_000);
    expect(second?.id).toBe("a");
    state = markBookmarkNudgeShown(state, "a", t0 + 12 * 3600_000);

    // 23h after t0 -> "b" is still inside its 24h cap and "a" inside 12h
    expect(selectDueBookmarkNudge(items, state, items.length, t0 + 23 * 3600_000)).toBeNull();

    // 24h after t0 -> "b" is eligible again
    const third = selectDueBookmarkNudge(items, state, items.length, t0 + 24 * 3600_000);
    expect(third?.id).toBe("b");
  });

  it("prunes removed bookmarks and stale shown entries (>48h)", () => {
    const now = Date.UTC(2026, 11, 23, 12, 0, 0);
    const state = {
      shownAtMs: {
        keep: now - 10 * 3600_000,
        removed: now - 2 * 3600_000,
        expired: now - 49 * 3600_000,
      },
      lastAnyShownAtMs: now - 2 * 3600_000,
      cachedItems: [makeItem("keep"), makeItem("removed")],
      cachedAtMs: now - 1000,
    };
    const pruned = pruneBookmarkNudgeState(state, new Set(["keep"]), now);
    expect(Object.keys(pruned.shownAtMs)).toEqual(["keep"]);
    expect(pruned.cachedItems.map((x) => x.id)).toEqual(["keep"]);
  });

  it("keeps zero inline styles and updates Create Ad, Terms, and FAQ copy", () => {
    const stripSrc = fs.readFileSync(
      path.join(REPO_ROOT, "components/Feed/BookmarkNudgeStrip.tsx"),
      "utf8"
    );
    const step2Src = fs.readFileSync(path.join(REPO_ROOT, "components/Ad/Step2Budget.tsx"), "utf8");
    const termsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "components/Terms/TermsEligibilityAndEarnSections.tsx"),
      "utf8"
    );
    const faqSrc = fs.readFileSync(path.join(REPO_ROOT, "components/faqData.ts"), "utf8");

    expect(stripSrc).not.toContain("style={{");
    expect(step2Src).toContain("graveyard");
    expect(step2Src).toContain("no extra cost");
    expect(termsSrc).toContain("once every 24 hours");
    expect(termsSrc).toContain("graveyard");
    expect(faqSrc).toContain("graveyard");
    expect(faqSrc).toContain("once every 24 hours");
  });

  it("passes peek=1 on passive Feed nudge while Bookmarks page load still marks viewed", () => {
    const nudgeHookSrc = fs.readFileSync(
      path.join(REPO_ROOT, "lib/hooks/useBookmarkFeedNudge.ts"),
      "utf8"
    );
    const bookmarksFeedSrc = fs.readFileSync(
      path.join(REPO_ROOT, "components/Feed/BookmarksFeed.tsx"),
      "utf8"
    );

    expect(nudgeHookSrc).toContain("/api/bookmarks?limit=20&peek=1");
    expect(nudgeHookSrc).not.toMatch(/fetch\(["']\/api\/bookmarks\?limit=20["']/);
    expect(bookmarksFeedSrc).toContain('"/api/bookmarks?limit=20"');
    expect(bookmarksFeedSrc).not.toContain("/api/bookmarks?limit=20&peek=1");
  });

  it("GET /api/bookmarks honors peek=1 (markViewed=false), normal load (markViewed=true), and summary ETag/304", async () => {
    vi.resetModules();
    const getBookmarkedFeedForUser = vi.fn(async (_email: string, opts: any) => ({
      ads: [],
      profiles: {},
      bookmarkedAdIds: [],
      unreadCount: opts.markViewed ? 0 : 3,
      nextCursor: null,
      hasMore: false,
    }));
    const getBookmarkSummaryForUser = vi.fn(async () => ({
      unreadCount: 3,
      totalBookmarks: 5,
      version: 1,
      updatedAt: 1700000000000,
      etag: 'W/"bm-3-5-abc"',
    }));

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "viewer@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
      getBookmarkedFeedForUser,
      getBookmarkSummaryForUser,
      toggleBookmarkForUser: vi.fn(),
    }));

    const { GET } = await import("@/app/api/bookmarks/route");

    const peekRes = await GET(new NextRequest("http://localhost/api/bookmarks?limit=20&peek=1"));
    expect(peekRes.status).toBe(200);
    expect(getBookmarkedFeedForUser).toHaveBeenLastCalledWith("viewer@example.com", {
      markViewed: false,
      limit: 20,
      cursor: null,
    });

    const viewRes = await GET(new NextRequest("http://localhost/api/bookmarks?limit=20"));
    expect(viewRes.status).toBe(200);
    expect(getBookmarkedFeedForUser).toHaveBeenLastCalledWith("viewer@example.com", {
      markViewed: true,
      limit: 20,
      cursor: null,
    });

    const sumRes = await GET(new NextRequest("http://localhost/api/bookmarks?mode=summary"));
    expect(sumRes.status).toBe(200);
    expect(sumRes.headers.get("etag")).toBe('W/"bm-3-5-abc"');

    const notModRes = await GET(
      new NextRequest("http://localhost/api/bookmarks?mode=summary", {
        headers: { "if-none-match": 'W/"bm-3-5-abc"' },
      })
    );
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers.get("etag")).toBe('W/"bm-3-5-abc"');
  });
});
