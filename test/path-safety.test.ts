import { equal } from 'node:assert';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { isRealPathInside } from '../src/path-safety.js';

test('realpath containment rejects symlink and separator-boundary escapes', async (context) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'night-shift-realpath-'));
  context.after(async () => rm(directory, { recursive: true, force: true }));
  const runs = path.join(directory, 'runs');
  const outside = path.join(directory, 'outside');
  await Promise.all([mkdir(runs), mkdir(outside)]);
  await symlink(outside, path.join(runs, 'escape'), 'dir');

  equal(await isRealPathInside(runs, path.join(runs, 'escape')), false);
  equal(await isRealPathInside(runs, `${runs}-other`), false);
  equal(await isRealPathInside(runs, path.join(runs, 'not-created-yet')), true);

  const missingRuns = path.join(directory, 'missing', 'runs');
  equal(await isRealPathInside(missingRuns, path.join(missingRuns, 'new-run')), true);
});
