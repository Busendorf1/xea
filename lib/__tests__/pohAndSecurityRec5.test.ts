import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { evaluateKinematics, type KinematicVector } from "@/lib/security/kinematicsEvaluator";
import {
  buildCoarseTelemetrySignature,
  buildNormalizedTelemetrySignature,
} from "@/lib/earn/pohValidator";

describe("Recommendation #5 (P0 #5): PoH & Security Hardening", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    process.env.EARN_TOKEN_SECRET = "rec5-test-earn-secret-key-32-chars!!";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/security/fraudTelemetry");
    vi.doUnmock("@/lib/clickhouse");
    vi.doUnmock("@/lib/webhookDispatcher");
    vi.doUnmock("@/lib/impressionBuffer");
    vi.doUnmock("@/lib/admin/marketTelemetryBuffer");
    vi.doUnmock("@/lib/monetization/recordUserClickProgress");
    vi.doUnmock("@/lib/feed/feedCaches");
    process.env = { ...originalEnv };
  });

  describe("1. evaluateKinematics & Edge kinematics parity", () => {
    it("rejects trivial synthetic inputs and never trusts isTrusted: true as a bypass", () => {
      // Empty
      expect(evaluateKinematics([]).isHuman).toBe(false);

      // 1-point tap with spoofed isTrusted: true
      expect(
        evaluateKinematics([{ x: 100, y: 200, t: 0, p: 0.5, mode: "tap", isTrusted: true }])
          .isHuman
      ).toBe(false);

      // 2-point zero-duration tap
      expect(
        evaluateKinematics([
          { x: 100, y: 200, t: 0, p: 0.5, mode: "tap", isTrusted: true },
          { x: 100, y: 200, t: 0, p: 0.5, mode: "tap", isTrusted: true },
        ]).isHuman
      ).toBe(false);

      // 2-point hold even >= 200ms and isTrusted: true
      expect(
        evaluateKinematics([
          { x: 120, y: 200, t: 0, p: 0.5, mode: "hold", isTrusted: true },
          { x: 120, y: 200, t: 400, p: 0.5, mode: "hold", isTrusted: true },
        ]).isHuman
      ).toBe(false);

      // 2-point swipe even with distance and duration and isTrusted: true
      expect(
        evaluateKinematics([
          { x: 10, y: 100, t: 0, p: 0.5, mode: "swipe", isTrusted: true },
          { x: 200, y: 105, t: 250, p: 0.5, mode: "swipe", isTrusted: true },
        ]).isHuman
      ).toBe(false);

      // isTrusted: false always immediately rejected
      expect(
        evaluateKinematics([
          { x: 10, y: 100, t: 0, p: 0.4, mode: "swipe", isTrusted: false },
          { x: 50, y: 103, t: 55, p: 0.55, mode: "swipe", isTrusted: false },
          { x: 110, y: 98, t: 125, p: 0.62, mode: "swipe", isTrusted: false },
          { x: 190, y: 102, t: 215, p: 0.48, mode: "swipe", isTrusted: false },
        ]).isHuman
      ).toBe(false);

      // NaN / Infinity coords rejected
      expect(
        evaluateKinematics([
          { x: Number.NaN, y: 100, t: 0, mode: "tap" },
          { x: 10, y: 100, t: 80, mode: "tap" },
        ]).isHuman
      ).toBe(false);

      // Type-coerced null / string / boolean coords & timestamps rejected
      expect(
        evaluateKinematics([
          { x: null as any, y: "" as any, t: false as any, mode: "tap" },
          { x: null as any, y: "" as any, t: true as any, mode: "tap" },
        ]).isHuman
      ).toBe(false);

      // Non-monotonic or negative timestamps rejected
      expect(
        evaluateKinematics([
          { x: 10, y: 20, t: 0, mode: "hold" },
          { x: 10, y: 20, t: 500, mode: "hold" },
          { x: 10, y: 20, t: 100, mode: "hold" },
        ]).isHuman
      ).toBe(false);
      expect(
        evaluateKinematics([
          { x: 10, y: 20, t: -50, mode: "tap" },
          { x: 12, y: 21, t: 50, mode: "tap" },
        ]).isHuman
      ).toBe(false);
      expect(
        evaluateKinematics([
          { x: 10, y: 20, t: 0, p: Number.NaN, mode: "tap" },
          { x: 12, y: 21, t: 50, p: 0.5, mode: "tap" },
        ]).isHuman
      ).toBe(false);

      // minTapSamples: 3 (used on earn) rejects a 2-point tap
      expect(
        evaluateKinematics(
          [
            { x: 100, y: 200, t: 0, p: 0.5, mode: "tap", isTrusted: true },
            { x: 102, y: 201, t: 85, p: 0.52, mode: "tap", isTrusted: true },
          ],
          { minTapSamples: 3 }
        ).isHuman
      ).toBe(false);
    });

    it("accepts legitimate human swipe, hold, 3-tap, and 2-sample CTA/keyboard clicks", () => {
      // Legitimate 2-sample CTA mouse/touch click (without relying on isTrusted: true)
      expect(
        evaluateKinematics([
          { x: 120, y: 340, t: 0, p: 0.5, mode: "tap" },
          { x: 121, y: 342, t: 75, p: 0.52, mode: "tap" },
        ]).isHuman
      ).toBe(true);

      // Legitimate keyboard/a11y Enter click (keydown -> click)
      expect(
        evaluateKinematics([
          { x: 240, y: 400, t: 0, p: 0.5, mode: "tap" },
          { x: 240, y: 400, t: 32, p: 0.5, mode: "tap" },
        ]).isHuman
      ).toBe(true);

      // Legitimate 3-tap earn challenge
      expect(
        evaluateKinematics(
          [
            { x: 50, y: 60, t: 0, p: 0.48, mode: "tap" },
            { x: 52, y: 59, t: 195, p: 0.53, mode: "tap" },
            { x: 49, y: 61, t: 420, p: 0.5, mode: "tap" },
          ],
          { minTapSamples: 3 }
        ).isHuman
      ).toBe(true);

      // Legitimate 4-sample hold
      expect(
        evaluateKinematics([
          { x: 120, y: 200, t: 0, p: 0.5, mode: "hold" },
          { x: 120, y: 200, t: 140, p: 0.52, mode: "hold" },
          { x: 121, y: 200, t: 310, p: 0.54, mode: "hold" },
          { x: 120, y: 200, t: 480, p: 0.51, mode: "hold" },
        ]).isHuman
      ).toBe(true);

      // Legitimate swipe
      expect(
        evaluateKinematics([
          { x: 10, y: 100, t: 0, p: 0.4, mode: "swipe" },
          { x: 42, y: 102, t: 50, p: 0.55, mode: "swipe" },
          { x: 95, y: 98, t: 115, p: 0.62, mode: "swipe" },
          { x: 160, y: 103, t: 185, p: 0.57, mode: "swipe" },
          { x: 225, y: 101, t: 270, p: 0.45, mode: "swipe" },
        ]).isHuman
      ).toBe(true);
    });

    it("blocks synthetic hold, swipe, and tap bots while preserving desktop/mobile human interactions", async () => {
      const edgeKin = await import("../../supabase/functions/_shared/kinematics");

      // --- Synthetic HOLD bots ---
      const flatHold3: KinematicVector[] = [
        { x: 0, y: 0, t: 0, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 200, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 400, p: 0.5, mode: "hold" },
      ];
      const hold3Jitter3ms: KinematicVector[] = [
        { x: 0, y: 0, t: 0, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 200, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 403, p: 0.5, mode: "hold" },
      ];
      const hold3Jitter1px: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "hold" },
        { x: 101, y: 200, t: 200, p: 0.5, mode: "hold" },
        { x: 100, y: 200, t: 400, p: 0.5, mode: "hold" },
      ];
      const sparseHold2s: KinematicVector[] = [
        { x: 120, y: 200, t: 0, p: 0.5, mode: "hold" },
        { x: 120, y: 200, t: 1000, p: 0.5, mode: "hold" },
        { x: 120, y: 200, t: 2000, p: 0.5, mode: "hold" },
      ];
      const flatHold20: KinematicVector[] = Array.from({ length: 20 }, (_, i) => ({
        x: 100,
        y: 200,
        t: i * 50,
        p: 0.5,
        mode: "hold",
      }));
      const hold3Dt200_215: KinematicVector[] = [
        { x: 0, y: 0, t: 0, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 200, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 415, p: 0.5, mode: "hold" },
      ];
      const hold5Dt3msDrift: KinematicVector[] = [
        { x: 0, y: 0, t: 0, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 100, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 200, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 300, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 403, p: 0.5, mode: "hold" },
      ];
      const hold20SingleDrift3ms: KinematicVector[] = Array.from({ length: 20 }, (_, i) => ({
        x: 100,
        y: 200,
        t: i * 50 + (i === 19 ? 3 : 0),
        p: 0.5,
        mode: "hold",
      }));
      const hold3Pressure001: KinematicVector[] = [
        { x: 0, y: 0, t: 0, p: 0.5, mode: "hold" },
        { x: 0, y: 0, t: 200, p: 0.51, mode: "hold" },
        { x: 0, y: 0, t: 400, p: 0.5, mode: "hold" },
      ];
      const hold3X2px: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "hold" },
        { x: 102, y: 200, t: 200, p: 0.5, mode: "hold" },
        { x: 100, y: 200, t: 400, p: 0.5, mode: "hold" },
      ];
      const hold5Sparse4s1px: KinematicVector[] = [
        { x: 120, y: 200, t: 0, p: 0.5, mode: "hold" },
        { x: 121, y: 200, t: 1000, p: 0.5, mode: "hold" },
        { x: 120, y: 200, t: 2000, p: 0.5, mode: "hold" },
        { x: 121, y: 200, t: 3000, p: 0.5, mode: "hold" },
        { x: 120, y: 200, t: 4000, p: 0.5, mode: "hold" },
      ];

      for (const botHold of [
        flatHold3,
        hold3Jitter3ms,
        hold3Jitter1px,
        sparseHold2s,
        flatHold20,
        hold3Dt200_215,
        hold5Dt3msDrift,
        hold20SingleDrift3ms,
        hold3Pressure001,
        hold3X2px,
        hold5Sparse4s1px,
      ]) {
        expect(evaluateKinematics(botHold).isHuman).toBe(false);
        expect(edgeKin.evaluateKinematics(botHold).isHuman).toBe(false);
      }

      // Single 5ms drift on 20-sample mobile hold is also rejected
      const hold20SingleDrift5ms: KinematicVector[] = Array.from({ length: 20 }, (_, i) => ({
        x: 100,
        y: 200,
        t: i * 50 + (i === 19 ? 5 : 0),
        p: 0.5,
        mode: "hold",
      }));
      expect(evaluateKinematics(hold20SingleDrift5ms, { isMobile: true }).isHuman).toBe(false);
      expect(edgeKin.evaluateKinematics(hold20SingleDrift5ms, { isMobile: true }).isHuman).toBe(false);

      // --- Synthetic SWIPE bots ---
      const swipeLinear1pxY: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 50, y: 100, t: 50, p: 0.5, mode: "swipe" },
        { x: 100, y: 100, t: 100, p: 0.5, mode: "swipe" },
        { x: 150, y: 100, t: 150, p: 0.5, mode: "swipe" },
        { x: 200, y: 101, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipeLinearAlt1pxY: KinematicVector[] = Array.from({ length: 6 }, (_, i) => ({
        x: i * 40,
        y: 100 + (i % 2),
        t: i * 50,
        p: 0.5,
        mode: "swipe",
      }));
      const swipe3PointLinear: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 100, y: 100, t: 100, p: 0.5, mode: "swipe" },
        { x: 200, y: 101, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipe3PointTeleport: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 1, y: 100, t: 1, p: 0.5, mode: "swipe" },
        { x: 200, y: 100, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipeDiagonalLinear: KinematicVector[] = Array.from({ length: 5 }, (_, i) => ({
        x: i * 50,
        y: 100 + i * 3,
        t: i * 50,
        p: 0.5,
        mode: "swipe",
      }));
      const swipeSparse1200ms: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 100, y: 100, t: 600, p: 0.5, mode: "swipe" },
        { x: 200, y: 100, t: 1200, p: 0.5, mode: "swipe" },
      ];
      const swipeLinear1pxPm3ms: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 50, y: 100, t: 47, p: 0.5, mode: "swipe" },
        { x: 100, y: 100, t: 100, p: 0.5, mode: "swipe" },
        { x: 150, y: 100, t: 147, p: 0.5, mode: "swipe" },
        { x: 200, y: 101, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipe3PointLinear4ms: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 100, y: 100, t: 100, p: 0.5, mode: "swipe" },
        { x: 200, y: 101, t: 204, p: 0.5, mode: "swipe" },
      ];
      const swipe3PointLinearP001: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 100, y: 100, t: 100, p: 0.51, mode: "swipe" },
        { x: 200, y: 101, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipe3PointTeleport3ms: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 1, y: 100, t: 3, p: 0.5, mode: "swipe" },
        { x: 200, y: 100, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipe3PointTeleport5msJump: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 195, y: 100, t: 5, p: 0.5, mode: "swipe" },
        { x: 200, y: 100, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipe3PointTeleport2pxY: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 1, y: 102, t: 1, p: 0.5, mode: "swipe" },
        { x: 200, y: 100, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipe5PointLinear2pxY: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 50, y: 100, t: 50, p: 0.5, mode: "swipe" },
        { x: 100, y: 100, t: 100, p: 0.5, mode: "swipe" },
        { x: 150, y: 100, t: 150, p: 0.5, mode: "swipe" },
        { x: 200, y: 102, t: 200, p: 0.5, mode: "swipe" },
      ];
      const swipe4PointSparse1s: KinematicVector[] = [
        { x: 0, y: 100, t: 0, p: 0.5, mode: "swipe" },
        { x: 60, y: 102, t: 333, p: 0.52, mode: "swipe" },
        { x: 120, y: 99, t: 666, p: 0.5, mode: "swipe" },
        { x: 180, y: 101, t: 1000, p: 0.51, mode: "swipe" },
      ];

      for (const botSwipe of [
        swipeLinear1pxY,
        swipeLinearAlt1pxY,
        swipe3PointLinear,
        swipe3PointTeleport,
        swipeDiagonalLinear,
        swipeSparse1200ms,
        swipeLinear1pxPm3ms,
        swipe3PointLinear4ms,
        swipe3PointLinearP001,
        swipe3PointTeleport3ms,
        swipe3PointTeleport5msJump,
        swipe3PointTeleport2pxY,
        swipe5PointLinear2pxY,
        swipe4PointSparse1s,
      ]) {
        expect(evaluateKinematics(botSwipe).isHuman).toBe(false);
        expect(edgeKin.evaluateKinematics(botSwipe).isHuman).toBe(false);
      }

      // --- Synthetic TAP bots ---
      const tapFixed: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 200, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 400, p: 0.5, mode: "tap" },
      ];
      const tap1pxJitter: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
        { x: 101, y: 200, t: 200, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 400, p: 0.5, mode: "tap" },
      ];
      const tap3msJitter: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 200, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 403, p: 0.5, mode: "tap" },
      ];
      const tapCombinedJitter: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
        { x: 101, y: 201, t: 200, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 403, p: 0.5, mode: "tap" },
      ];
      const tapLowCvSlow: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 1.0, mode: "tap" },
        { x: 101, y: 200, t: 500, p: 1.0, mode: "tap" },
        { x: 100, y: 200, t: 1010, p: 1.0, mode: "tap" },
      ];
      const tap3Dt200_215: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 200, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 415, p: 0.5, mode: "tap" },
      ];
      const tap3Pressure001: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 200, p: 0.51, mode: "tap" },
        { x: 100, y: 200, t: 400, p: 0.5, mode: "tap" },
      ];
      const tap3X2px: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
        { x: 102, y: 200, t: 200, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 400, p: 0.5, mode: "tap" },
      ];
      const tap3Pm6msJitter: KinematicVector[] = [
        { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
        { x: 101, y: 200, t: 194, p: 0.5, mode: "tap" },
        { x: 100, y: 200, t: 400, p: 0.5, mode: "tap" },
      ];

      for (const botTap of [
        tapFixed,
        tap1pxJitter,
        tap3msJitter,
        tapCombinedJitter,
        tapLowCvSlow,
        tap3Dt200_215,
        tap3Pressure001,
        tap3X2px,
        tap3Pm6msJitter,
      ]) {
        expect(evaluateKinematics(botTap, { minTapSamples: 3 }).isHuman).toBe(false);
        expect(edgeKin.evaluateKinematics(botTap, { minTapSamples: 3 }).isHuman).toBe(false);
      }

      // --- Legitimate human vectors (desktop mouse & mobile/Android constant pressure) ---
      const dts = [48, 53, 49, 55, 47, 52, 51, 46, 54, 50, 56, 48, 51, 53, 47, 50, 55, 49, 52, 48];
      let accT = 0;
      const desktopMouseHold: KinematicVector[] = [{ x: 320, y: 410, t: 0, p: 1.0, mode: "hold" }];
      for (const dt of dts) {
        accT += dt;
        desktopMouseHold.push({ x: 320, y: 410, t: accT, p: 1.0, mode: "hold" });
      }
      expect(evaluateKinematics(desktopMouseHold, { isMobile: false }).isHuman).toBe(true);
      expect(edgeKin.evaluateKinematics(desktopMouseHold, { isMobile: false }).isHuman).toBe(true);

      const desktopStationaryTap: KinematicVector[] = [
        { x: 300, y: 400, t: 0, p: 1.0, mode: "tap" },
        { x: 300, y: 400, t: 240, p: 1.0, mode: "tap" },
        { x: 300, y: 400, t: 560, p: 1.0, mode: "tap" },
      ];
      expect(evaluateKinematics(desktopStationaryTap, { minTapSamples: 3, isMobile: false }).isHuman).toBe(true);
      expect(edgeKin.evaluateKinematics(desktopStationaryTap, { minTapSamples: 3, isMobile: false }).isHuman).toBe(true);

      const mobileConstPressureHold: KinematicVector[] = Array.from({ length: 12 }, (_, i) => ({
        x: 180 + (i % 3 === 0 ? 0.5 : 0),
        y: 420 + (i % 4 === 0 ? -0.5 : 0),
        t: i * 50 + (i % 2 === 0 ? 0 : 7),
        p: 0.5,
        mode: "hold",
      }));
      expect(evaluateKinematics(mobileConstPressureHold, { isMobile: true }).isHuman).toBe(true);
      expect(edgeKin.evaluateKinematics(mobileConstPressureHold, { isMobile: true }).isHuman).toBe(true);

      const mobileHumanSwipe: KinematicVector[] = [
        { x: 60, y: 420, t: 0, p: 0.5, mode: "swipe" },
        { x: 88, y: 422, t: 38, p: 0.54, mode: "swipe" },
        { x: 132, y: 418, t: 82, p: 0.61, mode: "swipe" },
        { x: 190, y: 423, t: 140, p: 0.57, mode: "swipe" },
      ];
      expect(evaluateKinematics(mobileHumanSwipe, { isMobile: true }).isHuman).toBe(true);
      expect(edgeKin.evaluateKinematics(mobileHumanSwipe, { isMobile: true }).isHuman).toBe(true);

      const mobileConstPressureTap: KinematicVector[] = [
        { x: 150, y: 440, t: 0, p: 0.5, mode: "tap" },
        { x: 154, y: 442, t: 210, p: 0.5, mode: "tap" },
        { x: 149, y: 438, t: 480, p: 0.5, mode: "tap" },
      ];
      expect(evaluateKinematics(mobileConstPressureTap, { minTapSamples: 3, isMobile: true }).isHuman).toBe(true);
      expect(edgeKin.evaluateKinematics(mobileConstPressureTap, { minTapSamples: 3, isMobile: true }).isHuman).toBe(true);

      // isMobile adjusts flat-hold interval threshold (3ms spread rejected on mobile touch, allowed on desktop mouse)
      const borderlineHold3ms: KinematicVector[] = [
        { x: 200, y: 300, t: 0, p: 0.5, mode: "hold" },
        { x: 200, y: 300, t: 50, p: 0.5, mode: "hold" },
        { x: 200, y: 300, t: 103, p: 0.5, mode: "hold" },
        { x: 200, y: 300, t: 154, p: 0.5, mode: "hold" },
        { x: 200, y: 300, t: 207, p: 0.5, mode: "hold" },
        { x: 200, y: 300, t: 257, p: 0.5, mode: "hold" },
        { x: 200, y: 300, t: 310, p: 0.5, mode: "hold" },
        { x: 200, y: 300, t: 360, p: 0.5, mode: "hold" },
      ];
      // With dt=[50,53,51,53,50,53,50] (intervalSpread = 3):
      expect(evaluateKinematics(borderlineHold3ms, { isMobile: true }).isHuman).toBe(false);
      expect(evaluateKinematics(borderlineHold3ms, { isMobile: false }).isHuman).toBe(true);
    });

    it("mirrors hardening in Edge _shared/kinematics.ts and Edge handleRecordClick", async () => {
      const edgeKin = await import("../../supabase/functions/_shared/kinematics");
      expect(edgeKin.evaluateKinematics([]).isHuman).toBe(false);
      expect(
        edgeKin.evaluateKinematics([{ x: 0, y: 0, t: 0, mode: "tap", isTrusted: true }]).isHuman
      ).toBe(false);
      expect(
        edgeKin.evaluateKinematics([
          { x: 0, y: 0, t: 0, mode: "hold", isTrusted: true },
          { x: 0, y: 0, t: 300, mode: "hold", isTrusted: true },
        ]).isHuman
      ).toBe(false);
      expect(
        edgeKin.evaluateKinematics([
          { x: 0, y: 0, t: 0, mode: "swipe", isTrusted: true },
          { x: 180, y: 4, t: 200, mode: "swipe", isTrusted: true },
        ]).isHuman
      ).toBe(false);
      expect(
        edgeKin.evaluateKinematics([{ type: "hold", durationMs: 300, sampleCount: 2 }]).isHuman
      ).toBe(false);
      expect(
        edgeKin.evaluateKinematics([{ type: "swipe", durationMs: 200, sampleCount: 2, xDelta: 100 }])
          .isHuman
      ).toBe(false);
      // Edge raw type-coercion & non-monotonic timestamps rejected
      expect(
        edgeKin.evaluateKinematics([
          { x: null as any, y: "" as any, t: 0, mode: "tap" },
          { x: 0, y: 0, t: 40, mode: "tap" },
        ]).isHuman
      ).toBe(false);
      expect(
        edgeKin.evaluateKinematics([
          { x: 10, y: 20, t: 0, mode: "hold" },
          { x: 10, y: 20, t: 500, mode: "hold" },
          { x: 10, y: 20, t: 100, mode: "hold" },
        ]).isHuman
      ).toBe(false);
      // Edge summary unknown gesture kind & superhuman 3-tap cadence rejected
      expect(
        edgeKin.evaluateKinematics([{ type: "unknown", durationMs: 60, sampleCount: 2 }]).isHuman
      ).toBe(false);
      expect(
        edgeKin.evaluateKinematics([{ durationMs: 100, sampleCount: 2 }]).isHuman
      ).toBe(false);
      expect(
        edgeKin.evaluateKinematics([{ type: "tap", durationMs: 50, sampleCount: 3 }]).isHuman
      ).toBe(false);
      expect(
        edgeKin.evaluateKinematics([
          { x: 100, y: 200, t: 0, p: 0.5, mode: "tap" },
          { x: 102, y: 201, t: 75, p: 0.52, mode: "tap" },
        ]).isHuman
      ).toBe(true);

      const edgeClickSrc = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/engagementSeenClick.ts"),
        "utf8"
      );
      expect(edgeClickSrc).toContain("!Array.isArray(body?.telemetry)");
      expect(edgeClickSrc).toContain("body.telemetry.length === 0");
      expect(edgeClickSrc).toContain("!evaluateKinematics(body.telemetry).isHuman");
    });
  });

  describe("2. Full-trajectory replay signature hardening", () => {
    it("hashes beyond 24 points, detects tail tampering, and collides on ±1px jitter", () => {
      const makeHold40 = (jitterX = 0, jitterY = 0, tweakIndex30 = 0): KinematicVector[] =>
        Array.from({ length: 40 }, (_, i) => ({
          x: 120 + (i % 3 === 0 ? 0 : 8) + jitterX + (i === 30 ? tweakIndex30 : 0),
          y: 200 + (i % 4 === 0 ? 0 : 8) + jitterY,
          t: i * 50,
          p: 0.5,
          mode: "hold",
        }));

      const base = makeHold40(0, 0, 0);
      const jittered = makeHold40(1, -1, 0);
      const tailModified = makeHold40(0, 0, 64);

      const sigBase = buildNormalizedTelemetrySignature("ad-1", base);
      const sigJitter = buildNormalizedTelemetrySignature("ad-1", jittered);
      const sigTail = buildNormalizedTelemetrySignature("ad-1", tailModified);
      const sigOtherAd = buildNormalizedTelemetrySignature("ad-2", base);

      expect(sigJitter).toBe(sigBase);
      expect(sigTail).not.toBe(sigBase);
      expect(sigOtherAd).not.toBe(sigBase);

      // Full 64-hex SHA-256 hash format check in both Web & Edge sources
      const webPoh = fs.readFileSync(path.join(process.cwd(), "lib/earn/pohValidator.ts"), "utf8");
      const edgeTok = fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/earn-payout/tokenAndArchive.ts"),
        "utf8"
      );
      expect(webPoh).not.toContain(".slice(0, 24)");
      expect(edgeTok).not.toContain(".slice(0, 24)");
    });

    it("collides on +33px origin shift, +26ms time shift, and +26ms duration stretch while keeping distinct 2-sample CTA clicks separate", async () => {
      const makeHold40 = (
        offsetX = 0,
        offsetY = 0,
        offsetT = 0,
        stretchEndT = 0
      ): KinematicVector[] =>
        Array.from({ length: 40 }, (_, i) => ({
          x: 120 + (i % 3 === 0 ? 0 : 8) + offsetX,
          y: 200 + (i % 4 === 0 ? 0 : 8) + offsetY,
          t: i === 0 ? offsetT : i * 50 + offsetT + (i === 39 ? stretchEndT : 0),
          p: 0.5,
          mode: "hold",
        }));

      const base = makeHold40(0, 0, 0, 0);
      const originShift33 = makeHold40(33, 33, 0, 0);
      const timeShift26 = makeHold40(0, 0, 26, 0);
      const originAndTimeShift = makeHold40(33, 0, 26, 0);
      const durationStretch26 = makeHold40(0, 0, 0, 26);

      const sigBase = buildNormalizedTelemetrySignature("ad-replay", base);
      expect(buildNormalizedTelemetrySignature("ad-replay", originShift33)).toBe(sigBase);
      expect(buildNormalizedTelemetrySignature("ad-replay", timeShift26)).toBe(sigBase);
      expect(buildNormalizedTelemetrySignature("ad-replay", originAndTimeShift)).toBe(sigBase);
      expect(buildNormalizedTelemetrySignature("ad-replay", durationStretch26)).toBe(sigBase);

      // Edge _shared/telemetryReplay.ts byte-for-byte parity
      const edgeReplay = await import("../../supabase/functions/_shared/telemetryReplay");
      const expectedKey = `used:telemetry:u@paayh.com:${crypto
        .createHash("sha256")
        .update(sigBase)
        .digest("hex")}`;
      expect(await edgeReplay.buildEdgeTelemetryReplayKey("u@paayh.com", "ad-replay", base)).toBe(
        expectedKey
      );
      expect(
        await edgeReplay.buildEdgeTelemetryReplayKey("u@paayh.com", "ad-replay", originShift33)
      ).toBe(expectedKey);
      expect(
        await edgeReplay.buildEdgeTelemetryReplayKey("u@paayh.com", "ad-replay", timeShift26)
      ).toBe(expectedKey);
      expect(
        await edgeReplay.buildEdgeTelemetryReplayKey("u@paayh.com", "ad-replay", durationStretch26)
      ).toBe(expectedKey);

      // Tight 4px spatial quantization detects small interior shape tampering (+10px)
      const smallShapeTamper = makeHold40(0, 0, 0, 0).map((p, i) =>
        i === 20 ? { ...p, x: p.x + 10 } : p
      );
      expect(buildNormalizedTelemetrySignature("ad-replay", smallShapeTamper)).not.toBe(sigBase);

      // 3-point swipe & 3-tap origin shifts (+33px) also collide
      const swipeBase: KinematicVector[] = [
        { x: 10, y: 100, t: 0, p: 0.4, mode: "swipe" },
        { x: 70, y: 104, t: 60, p: 0.55, mode: "swipe" },
        { x: 150, y: 98, t: 135, p: 0.48, mode: "swipe" },
      ];
      const swipeShift33 = swipeBase.map((p) => ({ ...p, x: p.x + 33, t: p.t + 26 }));
      expect(buildNormalizedTelemetrySignature("ad-replay", swipeShift33)).toBe(
        buildNormalizedTelemetrySignature("ad-replay", swipeBase)
      );

      // 2-sample CTA clicks on two distinct buttons at different coordinates stay distinct
      const ctaPhone: KinematicVector[] = [
        { x: 100, y: 300, t: 0, p: 1.0, mode: "tap" },
        { x: 101, y: 301, t: 70, p: 1.0, mode: "tap" },
      ];
      const ctaWebsite: KinematicVector[] = [
        { x: 100, y: 450, t: 0, p: 1.0, mode: "tap" },
        { x: 101, y: 451, t: 70, p: 1.0, mode: "tap" },
      ];
      expect(buildNormalizedTelemetrySignature("ad-replay", ctaWebsite)).not.toBe(
        buildNormalizedTelemetrySignature("ad-replay", ctaPhone)
      );
      expect(buildCoarseTelemetrySignature("ad-replay", ctaPhone)).toBe("");
      expect(buildCoarseTelemetrySignature("ad-replay", ctaWebsite)).toBe("");

      // Boundary-straddling +26ms duration stretches collide on the coarse translation- & timing-invariant signature
      const hold1945 = Array.from({ length: 40 }, (_, i) => ({
        x: 120 + (i % 3 === 0 ? 0 : 8),
        y: 200 + (i % 4 === 0 ? 0 : 8),
        t: i === 39 ? 1945 : i * 50,
        p: 0.5,
        mode: "hold" as const,
      }));
      const hold1971 = hold1945.map((p, i) => (i === 39 ? { ...p, x: p.x + 33, t: 1971 } : { ...p, x: p.x + 33 }));
      const coarse1945 = buildCoarseTelemetrySignature("ad-replay", hold1945);
      expect(coarse1945).not.toBe("");
      expect(buildCoarseTelemetrySignature("ad-replay", hold1971)).toBe(coarse1945);

      const swipe149: KinematicVector[] = [
        { x: 10, y: 100, t: 0, p: 0.4, mode: "swipe" },
        { x: 55, y: 103, t: 48, p: 0.55, mode: "swipe" },
        { x: 115, y: 98, t: 110, p: 0.62, mode: "swipe" },
        { x: 185, y: 102, t: 149, p: 0.5, mode: "swipe" },
      ];
      const swipe175Shift33 = swipe149.map((p, i) => ({
        ...p,
        x: p.x + 33,
        t: i === 3 ? p.t + 26 : p.t,
      }));
      expect(buildCoarseTelemetrySignature("ad-replay", swipe175Shift33)).toBe(
        buildCoarseTelemetrySignature("ad-replay", swipe149)
      );

      // Coarse signature still rejects +10px interior shape tampering
      const hold1945Tamper = hold1945.map((p, i) => (i === 20 ? { ...p, x: p.x + 10 } : p));
      expect(buildCoarseTelemetrySignature("ad-replay", hold1945Tamper)).not.toBe(coarse1945);

      // Edge buildEdgeTelemetryReplayKeys matches Web coarse + primary keys byte-for-byte
      const edgeKeys = await edgeReplay.buildEdgeTelemetryReplayKeys("u@paayh.com", "ad-replay", hold1945);
      const expectedCoarseKey = `used:telemetry:u@paayh.com:${crypto
        .createHash("sha256")
        .update(coarse1945)
        .digest("hex")}`;
      expect(edgeKeys.coarse).toBe(expectedCoarseKey);
      const edgeKeys1971 = await edgeReplay.buildEdgeTelemetryReplayKeys("u@paayh.com", "ad-replay", hold1971);
      expect(edgeKeys1971.coarse).toBe(expectedCoarseKey);
      const edgeKeysCta = await edgeReplay.buildEdgeTelemetryReplayKeys("u@paayh.com", "ad-replay", ctaPhone);
      expect(edgeKeysCta.coarse).toBe("");
    });

    it("enforces strict hex validation for poh:v2: and default-off legacy SHA-256 proofs", async () => {
      const { computeTelemetryDigest, generateInteractionProof, verifyInteractionProof } = await import(
        "@/lib/security/proofOfHuman"
      );
      const secret = process.env.EARN_TOKEN_SECRET!;
      const payload = {
        adId: "ad-poh-v2",
        email: "u@paayh.com",
        servedAt: 1_750_000_000_000,
        completedAt: 1_750_000_020_000,
        telemetryDigest: computeTelemetryDigest([{ x: 10, y: 20, t: 100 }]),
      };
      const validV2 = generateInteractionProof(payload, secret);
      expect(validV2).toMatch(/^poh:v2:[0-9a-f]{96}$/);
      expect(verifyInteractionProof(payload, validV2, secret)).toBe(true);
      expect(verifyInteractionProof(payload, `poh:v2:${"z".repeat(96)}`, secret)).toBe(false);
      expect(verifyInteractionProof(payload, `poh:v2:${validV2.slice(7, 71)}`, secret)).toBe(false);

      const legacy256 = crypto
        .createHmac("sha256", secret)
        .update(`${payload.adId}:${payload.email}:${payload.servedAt}:${payload.completedAt}:${payload.telemetryDigest}`)
        .digest("hex");
      delete process.env.ALLOW_LEGACY_POH_SHA256;
      expect(verifyInteractionProof(payload, legacy256, secret)).toBe(false);
      process.env.ALLOW_LEGACY_POH_SHA256 = "true";
      expect(verifyInteractionProof(payload, legacy256, secret)).toBe(true);
      expect(verifyInteractionProof(payload, "z".repeat(64), secret)).toBe(false);
    });
  });

  describe("3. pohPollGate strict 42703 fail-open only", () => {
    it("fails open ONLY on error code 42703 and fails closed (503) on DB outages / timeouts / exceptions", async () => {
      const setupPollGate = async (
        impl: () => Promise<{ data: unknown; error: unknown }> | never
      ) => {
        vi.resetModules();
        vi.doMock("@/lib/redis", () => ({
          isRedisReady: () => false,
          default: { get: vi.fn(async () => null), del: vi.fn(async () => 1) },
        }));
        vi.doMock("@/lib/feed/feedCaches", () => ({
          l1AdDetailsCache: new Map(),
        }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: {
            from: vi.fn(() => ({
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn(impl),
            })),
          },
        }));
        return await import("@/lib/earn/pohPollGate");
      };

      // A. Missing column 42703 -> fails open
      const gate42703 = await setupPollGate(async () => ({
        data: null,
        error: { code: "42703", message: 'column addsactive.poll_options does not exist' },
      }));
      const resOpen = await gate42703.enforceEarnPollGate({
        adId: "ad-1",
        emailKey: "u@paayh.com",
        resolvedAdDetail: null,
        verifiedViewDurationMs: 20_000,
      });
      expect(resOpen.errorResult).toBeUndefined();

      // B. Statement timeout 57014 -> fails closed 503
      const gateTimeout = await setupPollGate(async () => ({
        data: null,
        error: { code: "57014", message: "canceling statement due to statement timeout" },
      }));
      const resTimeout = await gateTimeout.enforceEarnPollGate({
        adId: "ad-1",
        emailKey: "u@paayh.com",
        resolvedAdDetail: null,
        verifiedViewDurationMs: 20_000,
      });
      expect(resTimeout.errorResult?.errorResponse?.status).toBe(503);
      expect(await resTimeout.errorResult?.errorResponse?.json()).toMatchObject({
        code: "POLL_CHECK_UNAVAILABLE",
      });

      // C. Unexpected thrown exception -> fails closed 503
      const gateThrow = await setupPollGate(() => {
        throw new Error("ECONNRESET");
      });
      const resThrow = await gateThrow.enforceEarnPollGate({
        adId: "ad-1",
        emailKey: "u@paayh.com",
        resolvedAdDetail: null,
        verifiedViewDurationMs: 20_000,
      });
      expect(resThrow.errorResult?.errorResponse?.status).toBe(503);

      // D. Thrown 42703 exception -> fails open
      const gateThrow42703 = await setupPollGate(() => {
        const err: any = new Error("undefined column");
        err.code = "42703";
        throw err;
      });
      const resThrow42703 = await gateThrow42703.enforceEarnPollGate({
        adId: "ad-1",
        emailKey: "u@paayh.com",
        resolvedAdDetail: null,
        verifiedViewDurationMs: 20_000,
      });
      expect(resThrow42703.errorResult).toBeUndefined();
    });
  });

  describe("4. Web /api/campaigns/click mandatory telemetry", () => {
    it("rejects missing, empty, 1-point, 2-point hold/swipe, and untrusted clicks with 403 FRAUD_INTERCEPTED while allowing real 2-sample clicks", async () => {
      const fraudCalls: string[] = [];
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "clicker@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => false,
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: vi.fn(async (adId: string) => {
          fraudCalls.push(adId);
        }),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen: vi.fn(async () => 1),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 1,
          isMonetized: false,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          isExempt: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
          milestoneNotified: false,
        })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: "ad-rec5-click",
                ad_type: "business",
                user_email: "brand@paayh.com",
                is_paused: false,
                completed_at: null,
                impressions: 100,
                impression_count: 1,
                allow_bookmark: true,
              },
              error: null,
            })),
          })),
          rpc: vi.fn(async () => ({ data: { allowed: true, count: 1, limit: 2 }, error: null })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/click/route");
      const adId = "ad-rec5-click";
      const servedAt = Date.now() - 2000;
      const token = crypto
        .createHmac("sha256", process.env.EARN_TOKEN_SECRET!)
        .update(`${adId}:clicker@paayh.com:${servedAt}`)
        .digest("hex");

      const postClick = (extra: Record<string, unknown>) =>
        POST(
          new NextRequest("http://localhost:3000/api/campaigns/click", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ adId, clickType: "whatsapp", token, servedAt, ...extra }),
          })
        );

      for (const badBody of [
        {}, // omitted telemetry
        { telemetry: [] }, // empty telemetry
        { telemetry: [{ x: 10, y: 20, t: 0, mode: "tap", isTrusted: true }] }, // 1-point tap
        {
          telemetry: [
            { x: 10, y: 20, t: 0, mode: "hold", isTrusted: true },
            { x: 10, y: 20, t: 300, mode: "hold", isTrusted: true },
          ],
        }, // 2-point hold
        {
          telemetry: [
            { x: 10, y: 20, t: 0, mode: "swipe", isTrusted: true },
            { x: 180, y: 25, t: 200, mode: "swipe", isTrusted: true },
          ],
        }, // 2-point swipe
        {
          isTrusted: false,
          telemetry: [
            { x: 10, y: 20, t: 0, mode: "tap" },
            { x: 12, y: 21, t: 80, mode: "tap" },
          ],
        },
      ]) {
        const res = await postClick(badBody);
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({
          code: "FRAUD_INTERCEPTED",
          intercepted: true,
        });
      }
      expect(fraudCalls.length).toBe(6);

      // Legitimate 2-sample tap passes
      const okRes = await postClick({
        telemetry: [
          { x: 120, y: 340, t: 0, p: 0.5, mode: "tap" },
          { x: 122, y: 341, t: 72, p: 0.52, mode: "tap" },
        ],
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toMatchObject({ success: true, clickType: "whatsapp" });
    });
  });

  describe("5. Web /api/seen unconditional HMAC enforcement", () => {
    it("rejects missing token/servedAt with 403 regardless of NODE_ENV", async () => {
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => false,
        default: { get: vi.fn(async () => null) },
      }));

      const { POST } = await import("@/app/api/seen/route");
      expect(process.env.NODE_ENV).not.toBe("production");

      const resNoToken = await POST(
        new NextRequest("http://localhost:3000/api/seen", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: "ad-no-tok" }),
        })
      );
      expect(resNoToken.status).toBe(403);

      const resNoServedAt = await POST(
        new NextRequest("http://localhost:3000/api/seen", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: "ad-no-ts", token: "a".repeat(64) }),
        })
      );
      expect(resNoServedAt.status).toBe(403);
    });
  });

  describe("6. AdCard & FeedAdCardBody telemetry wiring", () => {
    it("ensures Web AdCard does not throttle pointerdown/keydown and Mobile FeedAdCardBody wires inline read_more press telemetry", () => {
      const adCardSrc = fs.readFileSync(
        path.join(process.cwd(), "components/ui/AdCard.tsx"),
        "utf8"
      );
      expect(adCardSrc).toContain("resolveEventIsTrusted(e),\n        false");
      expect(adCardSrc).toContain("resolveEventIsTrusted(e.nativeEvent), false");

      const mobileBodyPath = "C:/Users/USER/Desktop/xea-mobile/components/feed/FeedAdCardBody.tsx";
      if (fs.existsSync(mobileBodyPath)) {
        const mobileBodySrc = fs.readFileSync(mobileBodyPath, "utf8");
        expect(mobileBodySrc).toContain("openTextReaderWithClickTrack(e);");
        expect(mobileBodySrc).toContain("style={bodyStyles.readMoreInlineLink}");
        expect(mobileBodySrc).not.toContain("onPress={openTextReaderWithClickTrack}");
      }
    });
  });
});
