/**
 * Egress (2026-11-28): the resident loops that poll a hosted database while idle back off, without slowing work that
 * arrives. Synthetic engines and injected clocks; no database.
 *  - the legacy-authority gate reuses a pass for its TTL and re-asks after a refusal;
 *  - the movement watch skips reads while every source is idle and reads every tick again once one is not;
 *  - the worker's stall sweeps are replaced by one EXISTS while nothing could be swept, and run on an unknown answer;
 *  - the commit notifier, with `sync.on_commit` off, re-lists sources on its idle interval, and a nudge re-lists at once;
 *  - a resident heartbeat renews on RESIDENT_RENEWAL_MS, inside the liveness window it is judged by;
 *  - a cross-process wake is never attempted off Postgres.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { UnreviewedJobsGate } from '../src/core/minions/submission-authority.ts';
import { startMovementWatch, MOVEMENT_WATCH_MS } from '../src/core/persistence/sync-movement.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { LIST_EVERY_MS, startCommitNotifier, type NotifierSource } from '../src/core/commit-notifier.ts';
import { memoryNotifierStore } from './helpers/notifier-memory-store.ts';
import { CONSUMER_LIVE_MS, RESIDENT_RENEWAL_MS } from '../src/core/persistence/consumer-heartbeat.ts';
import { WAITER_IDLE_MAX_MS } from '../src/core/persistence/consumer-election.ts';
import { notifyWake, startVerifiedListen } from '../src/core/persistence/consumer-wake.ts';

const GATE_SQL = 'SELECT id, submission_authority FROM minion_jobs';

describe('UnreviewedJobsGate', () => {
  function engine(rows: () => unknown[]) {
    const calls = { n: 0 };
    return { calls, engine: { kind: 'pglite', executeRaw: async (sql: string) => { if (sql.includes(GATE_SQL)) calls.n++; return rows(); } } as unknown as BrainEngine };
  }
  test('a pass is reused for the TTL; TTL 0 asks every time', async () => {
    const e = engine(() => []);
    const cached = new UnreviewedJobsGate(e.engine, 60_000);
    for (let i = 0; i < 5; i++) await cached.assert();
    expect(e.calls.n).toBe(1);
    const live = new UnreviewedJobsGate(e.engine, 0);
    for (let i = 0; i < 3; i++) await live.assert();
    expect(e.calls.n).toBe(4);
  });
  test('a refusal is never remembered: the next call asks again', async () => {
    let legacy = true;
    const e = engine(() => legacy ? [{ id: 1, submission_authority: null }] : []);
    const gate = new UnreviewedJobsGate(e.engine, 60_000);
    await expect(gate.assert()).rejects.toThrow();
    legacy = false;
    await gate.assert();
    expect(e.calls.n).toBe(2);
  });
});

describe('movement watch idle backoff', () => {
  test('idle sources stretch the gap toward the ceiling; a pending source reads every tick again', async () => {
    // The real reader over an engine with no source bindings: an empty movement list counts as idle.
    const clock = { t: 1_000_000 };
    let fire: () => void = () => {};
    let reads = 0;
    const engine = { kind: 'pglite', executeRaw: async () => { reads++; return []; } } as unknown as BrainEngine;
    const watch = startMovementWatch(engine, { log: () => {}, now: () => clock.t,
      setInterval: ((fn: () => void) => { fire = fn; return 0; }) as unknown as typeof setInterval, clearInterval: (() => {}) as typeof clearInterval });
    const tickAndSettle = async () => { fire(); await new Promise(r => setTimeout(r, 5)); };
    await tickAndSettle();
    const afterFirst = reads;
    expect(afterFirst).toBeGreaterThan(0);
    // Ten minutes of ticks at the base cadence: far fewer reads than ticks.
    let ticksThatRead = 0;
    for (let i = 0; i < 10; i++) {
      const before = reads;
      clock.t += MOVEMENT_WATCH_MS;
      await tickAndSettle();
      if (reads > before) ticksThatRead++;
    }
    expect(ticksThatRead).toBeLessThanOrEqual(4);
    expect(ticksThatRead).toBeGreaterThan(0);
    watch.stop();
  });
});

describe('worker stall-sweep gate', () => {
  function worker(sweepable: () => Promise<boolean>) {
    const swept: string[] = [];
    const engine = { kind: 'postgres', reconnect: async () => {}, getConfig: async () => null, setConfig: async () => {}, executeRaw: async () => [] } as unknown as BrainEngine;
    const w = new MinionWorker(engine, { pollInterval: 1, stalledInterval: 5, healthCheckInterval: 0 });
    w.register('noop', async () => ({}));
    let claims = 0;
    (w as unknown as { queue: Record<string, unknown> }).queue = {
      ensureSchema: async () => {}, promoteDelayed: async () => [], hasOverdueWatchdogSuspect: async () => false,
      hasSweepableJobs: sweepable,
      claim: async () => { if (++claims > 60) w.stop(); await new Promise(r => setTimeout(r, 2)); return null; },
      handleStalled: async () => { swept.push('stalled'); return { requeued: [], dead: [] }; },
      handleTimeouts: async () => { swept.push('timeouts'); return []; },
      handleWallClockTimeouts: async () => { swept.push('wall'); return []; },
    };
    return { w, swept };
  }
  test('nothing sweepable: no sweep runs', async () => {
    const { w, swept } = worker(async () => false);
    await w.start();
    expect(swept).toEqual([]);
  });
  test('sweepable, or an unknown answer: the sweeps run', async () => {
    const yes = worker(async () => true);
    await yes.w.start();
    expect(yes.swept).toContain('stalled');
    const unknown = worker(async () => { throw new Error('read failed'); });
    await unknown.w.start();
    expect(unknown.swept).toContain('stalled');
  });
});

describe('commit notifier idle list interval', () => {
  test('with the flag off, sources re-list on idleListMs, and a nudge re-lists at once', async () => {
    const w = { t: 1_000_000 };
    let lists = 0;
    let timer: (() => void) | null = null;
    const n = startCommitNotifier({
      resident: 'serve', log: () => {}, hostId: '00000000-0000-4000-8000-00000000e9e5', store: memoryNotifierStore({ lastCommit: () => null }),
      now: () => w.t, pollMs: 3000, quietMs: 400, heartbeatMs: 10_000, maxConcurrent: 1,
      setInterval: () => 'interval', clearInterval: () => {}, setTimeout: (fn: () => void) => { timer = fn; return 'timer'; }, clearTimeout: () => {},
      readFlag: async () => false,
      listSources: async (): Promise<NotifierSource[]> => { lists++; return []; },
      lastCommit: async () => null, revParse: async () => 'a'.repeat(40), syncRunning: () => false, drainHeld: async () => false,
      startSync: async () => ({ jobId: 'j' }), jobStatus: () => null,
      idleListMs: 300_000,
    });
    await n.tick();
    const first = lists;
    w.t += LIST_EVERY_MS; await n.tick();
    expect(lists).toBe(first);
    w.t += 300_000; await n.tick();
    expect(lists).toBe(first + 1);
    n.nudge();
    (timer as unknown as () => void)?.();
    await n.tick();
    expect(lists).toBe(first + 2);
    await n.stop();
  });
});

describe('liveness windows', () => {
  test('a resident renews three times per live window; a waiter re-reads within it', () => {
    expect(CONSUMER_LIVE_MS).toBe(3 * RESIDENT_RENEWAL_MS);
    expect(WAITER_IDLE_MAX_MS).toBeLessThan(CONSUMER_LIVE_MS);
  });
});

describe('cross-process wakes off Postgres', () => {
  test('no LISTEN and no NOTIFY on PGLite', async () => {
    let statements = 0;
    const engine = { kind: 'pglite', executeRaw: async () => { statements++; return []; } } as unknown as BrainEngine;
    const listen = await startVerifiedListen(engine, 'gbrain_test_wake', () => {});
    expect(listen.verified).toBe(false);
    notifyWake(engine, 'gbrain_test_wake', 'x');
    await new Promise(r => setTimeout(r, 5));
    expect(statements).toBe(0);
  });
});
