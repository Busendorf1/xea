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
let activeRole: "all" | "core" | "hls" = "all";
let activeWorkers: string[] = [];

let queueDepthInterval: NodeJS.Timeout | null = null;

// Import the lifecycle module dynamically to avoid ES6 hoisting before dotenv loads
async function startWorker() {
  const lifecycleModule = await import("../lib/workers/lifecycle");
  const { role, enabledWorkers } = await lifecycleModule.startWorkers(process.env.WORKER_ROLE);
  activeRole = role;
  activeWorkers = enabledWorkers;
  shutdownFn = lifecycleModule.shutdownWorkers;
  console.log(
    `⚡ Queue workers successfully booted (role=${role}, workers=[${enabledWorkers.join(", ")}]). Listening to Redis...`
  );

  // Monitor BullMQ queue depth scoped to the active WORKER_ROLE
  const { feedQueue, paymentQueue, campaignsQueue, hlsQueue } = await import("../lib/queue");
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

startWorker().catch((err) => {
  console.error("❌ Fatal error starting BullMQ worker process:", err);
  process.exit(1);
});

// Bind to port to satisfy Render's Web/Worker Service health checks
const PORT = process.env.PORT || 10000;
const server = http.createServer(async (req, res) => {
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        status: "healthy",
        role: activeRole,
        workers: activeWorkers,
        timestamp: new Date().toISOString(),
      })
    );
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end(`Paayh queue worker (role=${activeRole}) is active and listening.\n`);
}).listen(PORT, () => {
  console.log(`📡 Render Health Check server listening on port ${PORT}`);
});

let isShuttingDown = false;

// Graceful shutdown handling for Render deployments and container autoscaling
const handleGracefulShutdown = async (signal: string) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n🛑 Received ${signal}. Initiating graceful shutdown...`);

  const forceExitTimer = setTimeout(() => {
    console.error("⏰ Force-exiting worker process after 15s graceful shutdown timeout.");
    process.exit(1);
  }, 15_000);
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

  // Drain and shut down BullMQ workers
  if (shutdownFn) {
    await shutdownFn().catch((err) => {
      console.error("❌ Error during worker shutdownFn:", err);
    });
  }

  clearTimeout(forceExitTimer);
  console.log("👋 Worker process exited cleanly.");
  process.exit(0);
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

