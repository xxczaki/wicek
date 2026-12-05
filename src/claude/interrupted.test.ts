import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { saveInterruptedRun, takeInterruptedRun } from './interrupted.ts';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'wicek-interrupted-'));

test('returns a saved run once, then nothing', () => {
	const run = {
		channelId: 'channel-1',
		userId: 'user-1',
		pendingMessages: ['also check the logs'],
		resumeCount: 1,
	};
	saveInterruptedRun(run);

	assert.deepEqual(takeInterruptedRun(), run);
	assert.equal(takeInterruptedRun(), undefined);
});

test('drops an unreadable file', () => {
	writeFileSync(
		join(process.env.DATA_DIR ?? '', 'interrupted-run.json'),
		'{not json',
	);

	assert.equal(takeInterruptedRun(), undefined);
	assert.equal(takeInterruptedRun(), undefined);
});
