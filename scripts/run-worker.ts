import http from "http";
import dotenv from "dotenv";
import path from "path";

// Load environment variables from .env and .env.local
dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

console.log("🚀 Starting Standalone BullMQ Worker Process...");
console.log(`📡 Redis Host: ${process.env.REDIS_HOST || "Not configured"}`);
console.log(`🎭 Configured WORKER_ROLE: ${process.env.WORKER_ROLE || "all"}`);

let shutdownFn: (() => Promise<void>) | null = null;
let shutdownPromise: Promise<void> | null = null;
let activeRole: "all" | "core" | "hls" = "all";
let activeWorkers: string[] = [];
let isWorkerReady = false;
let isShuttingDown = false;
let shutdownExitCode = 0;
let startupFailed = false;

let queueDepthInterval: NodeJS.Timeout | null = null;

function runSharedShutdown(): Promise<void> {
  if (!shutdownFn) return Promise.resolve();
  if (!shutdownPromise) {
    const fn = shutdownFn;
    shutdownPromise = Promise.resolve()
      .then(() => fn())
      .catch((err) => {
        console.error("❌ Error during worker shutdown:", err);
      });
  }
  return shutdownPromise;
}

// Import the lifecycle module dynamically to avoid ES6 hoisting before dotenv loads
async function startWorker() {
  const lifecycleModule = await import("../lib/workers/lifecycle");
  const { role, enabledWorkers } = await lifecycleModule.startWorkers(process.env.WORKER_ROLE);
  shutdownFn = lifecycleModule.shutdownWorkers;
  if (isShuttingDown) {
    console.log("🛑 Shutdown requested while workers were booting; draining immediately...");
    await runSharedShutdown();
    return;
  }
  activeRole = role;
  activeWorkers = enabledWorkers;
  isWorkerReady = true;
  console.log(
    `⚡ Queue workers successfully booted (role=${role}, workers=[${enabledWorkers.join(", ")}]). Listening to Redis...`
  );

  // Monitor BullMQ queue depth scoped to the active WORKER_ROLE
  const { feedQueue, paymentQueue, campaignsQueue, hlsQueue } = await import("../lib/queue");
  if (isShuttingDown) return;
  queueDepthInterval = setInterval(async () => {
    try {
      if (role === "hls") {
        const hlsWaiting = await hlsQueue.getWaitingCount().catch(() => 0);
        if (hlsWaiting > 25) {
          console.warn(
            `🚨 HIGH HLS QUEUE DEPTH ALERT: ${hlsWaiting} video transcode jobs pending. ` +
            `Consider scaling xea-hls-worker instances.`
          );
        }
        return;
      }

      const [feedWaiting, paymentWaiting, campaignsWaiting, hlsWaiting] = await Promise.all([
        feedQueue.getWaitingCount().catch(() => 0),
        paymentQueue.getWaitingCount().catch(() => 0),
        campaignsQueue.getWaitingCount().catch(() => 0),
        role === "all" ? hlsQueue.getWaitingCount().catch(() => 0) : Promise.resolve(0),
      ]);
      const totalWaiting = feedWaiting + paymentWaiting + campaignsWaiting;
      if (totalWaiting > 500) {
        console.warn(
          `🚨 HIGH QUEUE DEPTH ALERT: ${totalWaiting} jobs pending (Feed: ${feedWaiting}, Payment: ${paymentWaiting}, Campaigns: ${campaignsWaiting}${role === "all" ? `, HLS: ${hlsWaiting}` : ""}). ` +
          `Queue backpressure detected! Ensure Render worker is autoscaling to 2–4 instances (Active user threshold > 20,000 users).`
        );
      }
    } catch {}
  }, 30000);
  if (queueDepthInterval && typeof queueDepthInterval.unref === "function") {
    queueDepthInterval.unref();
  }
}

const startupPromise: Promise<void> = startWorker().catch((err) => {
  if (isShuttingDown) {
    console.error("⚠️ Worker startup task rejected during shutdown:", err);
    return;
  }
  startupFailed = true;
  console.error("❌ Fatal error starting BullMQ worker process:", err);
  process.exit(1);
});

// Bind to port to satisfy Render's Web/Worker Service health checks
const PORT = process.env.PORT || 10000;
const server = http.createServer(async (req, res) => {
  const pathname = (req.url || "/").split("?")[0];
  if (pathname === "/livez") {
    const alive = !startupFailed && !isShuttingDown;
    res.writeHead(alive ? 200 : 503, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: alive ? "alive" : isShuttingDown ? "draining" : "failed",
        ready: isWorkerReady,
        role: activeRole,
        timestamp: new Date().toISOString(),
      })
    );
    return;
  }
  if (pathname === "/health" || pathname === "/ready" || pathname === "/") {
    const healthy = isWorkerReady && !isShuttingDown && !startupFailed;
    const statusLabel = isShuttingDown
      ? "draining"
      : startupFailed
      ? "failed"
      : !isWorkerReady
      ? "starting"
      : "healthy";
    res.writeHead(healthy ? 200 : 503, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: statusLabel,
        ready: isWorkerReady,
        shuttingDown: isShuttingDown,
        role: activeRole,
        workers: activeWorkers,
        timestamp: new Date().toISOString(),
      })
    );
    return;
  }
  const available = isWorkerReady && !isShuttingDown && !startupFailed;
  res.writeHead(available ? 200 : 503, { "Content-Type": "text/plain" });
  res.end(`Paayh queue worker (role=${activeRole}) status=${available ? "active" : isShuttingDown ? "draining" : startupFailed ? "failed" : "starting"}.\n`);
}).listen(PORT, () => {
  console.log(`📡 Render Health Check server listening on port ${PORT}`);
});

// Graceful shutdown handling for Render deployments and container autoscaling
const handleGracefulShutdown = async (signal: string) => {
  if (signal === "uncaughtException") {
    shutdownExitCode = 1;
  }
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n🛑 Received ${signal}. Initiating graceful shutdown...`);

  const forceExitTimer = setTimeout(() => {
    console.error("⏰ Force-exiting worker process after 25s graceful shutdown timeout.");
    process.exit(1);
  }, 25_000);
  if (typeof forceExitTimer.unref === "function") forceExitTimer.unref();

  // Close HTTP server
  server.close(() => {
    console.log("📡 Render HTTP health check server stopped.");
  });

  // Clear queue depth interval
  if (queueDepthInterval) {
    clearInterval(queueDepthInterval);
    queueDepthInterval = null;
  }

  // Drain and shut down BullMQ workers (deduplicated via shared shutdownPromise; wait for in-flight boot if shutdown arrived mid-start)
  if (shutdownFn) {
    await runSharedShutdown();
  } else {
    await startupPromise.catch(() => {});
    if (shutdownFn) {
      await runSharedShutdown();
    }
  }

  clearTimeout(forceExitTimer);
  console.log(shutdownExitCode === 0 ? "👋 Worker process exited cleanly." : "👋 Worker process exited with errors.");
  process.exit(shutdownExitCode);
};

process.on("unhandledRejection", (reason) => {
  console.error(
    JSON.stringify({
      level: "error",
      event: "worker_unhandled_rejection",
      reason: reason instanceof Error ? reason.stack || reason.message : String(reason),
      timestamp: new Date().toISOString(),
    })
  );
});

process.on("uncaughtException", (err) => {
  console.error(
    JSON.stringify({
      level: "fatal",
      event: "worker_uncaught_exception",
      error: err?.stack || err?.message || String(err),
      timestamp: new Date().toISOString(),
    })
  );
  void handleGracefulShutdown("uncaughtException");
});

process.on("SIGTERM", () => void handleGracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void handleGracefulShutdown("SIGINT"));

