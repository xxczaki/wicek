import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { z } from 'zod';

const MAX_ITEMS_PER_BATCH = 5000;

const sampleSchema = z
	.object({
		uuid: z.guid(),
		type: z.string().regex(/^[A-Za-z0-9]{1,64}$/),
		start: z.iso.datetime(),
		end: z.iso.datetime(),
		value: z.number().finite().nullable(),
		unit: z.string().max(32).nullable(),
		label: z.string().max(64).nullable(),
		source: z.string().max(200),
		metadata: z
			.record(z.string().max(64), z.union([z.number(), z.string().max(200)]))
			.nullable(),
	})
	.strict();

const batchSchema = z
	.object({
		samples: z.array(sampleSchema).max(MAX_ITEMS_PER_BATCH),
		deleted: z.array(z.guid()).max(MAX_ITEMS_PER_BATCH),
	})
	.strict();

export type HealthBatch = z.infer<typeof batchSchema>;

export function parseHealthBatch(value: unknown): HealthBatch | undefined {
	const result = batchSchema.safeParse(value);
	return result.success ? result.data : undefined;
}

export class HealthStore {
	#database: DatabaseSync;
	#upsertSample: StatementSync;
	#deleteSample: StatementSync;

	constructor(path: string) {
		this.#database = new DatabaseSync(path);
		this.#database.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS samples (
				uuid TEXT PRIMARY KEY,
				type TEXT NOT NULL,
				start TEXT NOT NULL,
				end TEXT NOT NULL,
				value REAL,
				unit TEXT,
				label TEXT,
				source TEXT NOT NULL,
				metadata TEXT,
				received_at TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS samples_type_start ON samples (type, start);
		`);
		this.#upsertSample = this.#database.prepare(`
			INSERT INTO samples (uuid, type, start, end, value, unit, label, source, metadata, received_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (uuid) DO UPDATE SET
				type = excluded.type, start = excluded.start, end = excluded.end,
				value = excluded.value, unit = excluded.unit, label = excluded.label,
				source = excluded.source, metadata = excluded.metadata,
				received_at = excluded.received_at
		`);
		this.#deleteSample = this.#database.prepare(
			'DELETE FROM samples WHERE uuid = ?',
		);
	}

	apply(batch: HealthBatch) {
		const receivedAt = new Date().toISOString();
		this.#database.exec('BEGIN');
		try {
			for (const sample of batch.samples) {
				this.#upsertSample.run(
					sample.uuid.toUpperCase(),
					sample.type,
					sample.start,
					sample.end,
					sample.value,
					sample.unit,
					sample.label,
					sample.source,
					sample.metadata ? JSON.stringify(sample.metadata) : null,
					receivedAt,
				);
			}
			for (const uuid of batch.deleted) {
				this.#deleteSample.run(uuid.toUpperCase());
			}
			this.#database.exec('COMMIT');
		} catch (error) {
			this.#database.exec('ROLLBACK');
			throw error;
		}
	}

	close() {
		this.#database.close();
	}
}
