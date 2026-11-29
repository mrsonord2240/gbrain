/**
 * Cross-process wakes, so an idle resident loop can stretch its poll (egress: every idle poll is a billed statement)
 * without work that ANOTHER process records waiting out that longer poll.
 *
 * - `startVerifiedListen`: LISTEN on a channel only where a LISTEN can be trusted, chosen exactly as the sync-queue wake
 *   chooses (sync-queue-wake.ts): the engine's direct route, or a pool that is not a transaction pooler; a probe NOTIFY
 *   must arrive within `LISTEN_PROBE_MS`. Anything else resolves unverified and the caller keeps its short poll.
 * - Persistence consumer: a resident full consumer listens on `PERSISTENCE_WAKE_CHANNEL` for its host id; a process that
 *   admits a write it will not publish itself (a waiter-only consumer deferring to this host's owner, or a write still
 *   pending when its waiter gives up) sends one NOTIFY. Verified, the idle ceiling is `LISTENING_IDLE_MAX_MS`.
 * - Commit notifier: a wanted marker's writer notifies `SYNC_MARKER_WAKE_CHANNEL` (notifier/store.ts); the resident
 *   notifier nudges itself on it (notifier/resident.ts).
 *
 * The poll stays the backstop everywhere: a lost notification costs at most one long poll interval.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { chooseSyncQueueWake, listenSql, LISTEN_PROBE_MS } from '../minions/sync-queue-wake.ts';

export const PERSISTENCE_WAKE_CHANNEL = 'gbrain_persistence_wake';
export const SYNC_MARKER_WAKE_CHANNEL = 'gbrain_sync_marker_wake';
/** The idle ceiling without a verified wake channel (the consumer's historical default). */
export const DEFAULT_IDLE_MAX_MS = 5_000;
/** The idle ceiling once a verified LISTEN can bring the next tick forward. */
export const LISTENING_IDLE_MAX_MS = 60_000;

export interface VerifiedListen { readonly verified: boolean; stop(): Promise<void> }

/** LISTEN on `channel`, calling `onPayload` for every payload but the probe; unverified (listening to nothing) where a LISTEN cannot be trusted. Never throws. */
export async function startVerifiedListen(engine: BrainEngine, channel: string, onPayload: (payload: string) => void,
  env: Record<string, string | undefined> = process.env): Promise<VerifiedListen> {
  const unverified: VerifiedListen = { verified: false, stop: async () => {} };
  if (env.GBRAIN_IDLE_WAKE === '0') return unverified;
  const choice = chooseSyncQueueWake(engine, { ...env, GBRAIN_WORKER_SYNC_WAKE: undefined });
  if (choice.mode !== 'listen') return unverified;
  try {
    const sql = await listenSql(engine, choice.reason);
    const probe = `probe:${randomUUID()}`;
    let probed: () => void = () => {};
    const arrived = new Promise<boolean>(resolve => {
      probed = () => resolve(true);
      setTimeout(() => resolve(false), LISTEN_PROBE_MS).unref?.();
    });
    let stopped = false;
    const listener = await sql.listen(channel, payload => {
      if (payload === probe) { probed(); return; }
      if (!stopped) onPayload(payload);
    });
    await engine.executeRaw('SELECT pg_notify($1, $2)', [channel, probe]);
    if (await arrived) return { verified: true, stop: async () => { stopped = true; await listener.unlisten().catch(() => {}); } };
    await listener.unlisten().catch(() => {});
  } catch { /* unverified: the caller's short poll stays */ }
  return unverified;
}

/** LISTEN for persistence wakes addressed to `hostId`. */
export function startConsumerWakeListener(engine: BrainEngine, hostId: string, onWake: () => void,
  env: Record<string, string | undefined> = process.env): Promise<VerifiedListen> {
  return startVerifiedListen(engine, PERSISTENCE_WAKE_CHANNEL, payload => { if (payload === hostId) onWake(); }, env);
}

/** Fire-and-forget NOTIFY on Postgres; a lost wake costs one long poll interval. */
export function notifyWake(engine: Pick<BrainEngine, 'executeRaw'> & { kind?: string }, channel: string, payload: string): void {
  if (engine.kind !== 'postgres') return;
  void engine.executeRaw('SELECT pg_notify($1, $2)', [channel, payload]).catch(() => {});
}

/** Ask this host's listening consumer to tick now. */
export function notifyConsumerWake(engine: BrainEngine, hostId: string): void {
  notifyWake(engine, PERSISTENCE_WAKE_CHANNEL, hostId);
}
