-- Concurrent index for public.replay_guard_keys TTL pruning (runs outside transaction)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_replay_guard_keys_expires_at
    ON public.replay_guard_keys (expires_at);
