import { readdir, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

const PARTIAL_DOWNLOAD_SUFFIX = '.crdownload';

export type Download = { name: string; bytes: number; modifiedAt: string };

export async function listDownloads(directory: string): Promise<Download[]> {
	const entries = await readdir(directory, { withFileTypes: true }).catch(
		() => [],
	);
	const downloads = await Promise.all(
		entries
			.filter(
				(entry) =>
					entry.isFile() && !entry.name.endsWith(PARTIAL_DOWNLOAD_SUFFIX),
			)
			.map(async ({ name }) => {
				const { size, mtime } = await stat(join(directory, name));
				return { name, bytes: size, modifiedAt: mtime.toISOString() };
			}),
	);
	return downloads.sort((first, second) =>
		second.modifiedAt.localeCompare(first.modifiedAt),
	);
}

export async function findDownload(
	directory: string,
	name: string,
): Promise<string | undefined> {
	if (!name || name !== basename(name) || name.startsWith('.')) {
		return undefined;
	}
	const downloads = await listDownloads(directory);
	return downloads.some((download) => download.name === name)
		? join(directory, name)
		: undefined;
}
