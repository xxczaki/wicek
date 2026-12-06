import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { findDownload, listDownloads } from './downloads.ts';

const DOWNLOADS_DIRECTORY = await mkdtemp(join(tmpdir(), 'wicek-downloads-'));
await writeFile(join(DOWNLOADS_DIRECTORY, 'older.pdf'), 'old');
await utimes(join(DOWNLOADS_DIRECTORY, 'older.pdf'), 1, 1);
await writeFile(join(DOWNLOADS_DIRECTORY, 'letter.pdf'), 'letter');
await writeFile(join(DOWNLOADS_DIRECTORY, 'partial.pdf.crdownload'), 'p');

after(() => rm(DOWNLOADS_DIRECTORY, { recursive: true, force: true }));

describe('browser downloads', () => {
	it('lists finished downloads, newest first', async () => {
		const downloads = await listDownloads(DOWNLOADS_DIRECTORY);
		assert.deepEqual(
			downloads.map(({ name, bytes }) => ({ name, bytes })),
			[
				{ name: 'letter.pdf', bytes: 6 },
				{ name: 'older.pdf', bytes: 3 },
			],
		);
	});

	it('returns an empty list when the directory is missing', async () => {
		assert.deepEqual(await listDownloads(join(DOWNLOADS_DIRECTORY, 'x')), []);
	});

	it('finds only listed downloads', async () => {
		assert.equal(
			await findDownload(DOWNLOADS_DIRECTORY, 'letter.pdf'),
			join(DOWNLOADS_DIRECTORY, 'letter.pdf'),
		);
		for (const name of [
			'',
			'../letter.pdf',
			'/etc/passwd',
			'partial.pdf.crdownload',
			'missing.pdf',
		]) {
			assert.equal(await findDownload(DOWNLOADS_DIRECTORY, name), undefined);
		}
	});
});
