import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { HealthStore, parseHealthBatch } from './store.ts';

const DATABASE_PATH = join(
	await mkdtemp(join(tmpdir(), 'wicek-health-')),
	'health.db',
);

const STEPS_UUID = '0B5E1C2A-6B9E-4C38-9A57-1F0E2D3C4B5A';
const SLEEP_UUID = '7D2F3E4A-1B2C-4D5E-8F90-A1B2C3D4E5F6';

const steps = {
	uuid: STEPS_UUID,
	type: 'stepCount',
	start: '2026-12-01T08:00:00Z',
	end: '2026-12-01T08:10:00Z',
	value: 812,
	unit: 'count',
	label: null,
	source: 'iPhone',
	metadata: null,
};

test('validates batches strictly', () => {
	assert.ok(parseHealthBatch({ samples: [steps], deleted: [] }));
	assert.equal(
		parseHealthBatch({ samples: [{ ...steps, extra: 1 }], deleted: [] }),
		undefined,
	);
	assert.equal(
		parseHealthBatch({
			samples: [{ ...steps, type: 'DROP TABLE' }],
			deleted: [],
		}),
		undefined,
	);
	assert.equal(parseHealthBatch({ samples: [] }), undefined);
});

test('upserts samples by UUID and applies deletions', () => {
	const store = new HealthStore(DATABASE_PATH);
	const sleep = {
		...steps,
		uuid: SLEEP_UUID,
		type: 'sleepAnalysis',
		value: null,
		unit: null,
		label: 'asleepDeep',
	};

	store.apply({ samples: [steps, sleep], deleted: [] });
	store.apply({ samples: [{ ...steps, value: 900 }], deleted: [] });
	store.apply({ samples: [], deleted: [SLEEP_UUID.toLowerCase()] });
	store.close();

	const database = new DatabaseSync(DATABASE_PATH, { readOnly: true });
	const rows = database.prepare('SELECT uuid, value FROM samples').all();
	database.close();
	assert.deepEqual(
		rows.map((row) => ({ ...row })),
		[{ uuid: STEPS_UUID, value: 900 }],
	);
});
