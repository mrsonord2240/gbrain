/**
 * The warm socket probe on a platform with no POSIX uid (Windows). The serve never binds a warm socket there
 * (server.ts refuses without a uid), so the probe answers `absent`; `refused (no_uid)` failed every Windows
 * `gbrain upgrade --restart-only` with restart_unverified. Kept out of cli-socket.test.ts, which needs a uid to load.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeCliSocket } from '../src/core/cli-socket/probe.ts';
import { withEnv } from './helpers/with-env.ts';

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-probe-no-uid-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

test('no POSIX uid: the probe reports absent, never refused (no_uid)', async () => {
  mkdirSync(join(root, '.gbrain'), { recursive: true });
  writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: 'postgresql://u@db.example:5432/postgres' }));
  const state = await withEnv({ GBRAIN_HOME: root, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined },
    () => probeCliSocket({ ok: true, read: () => 0 } as never, () => undefined));
  expect(state).toEqual({ state: 'absent' });
});
