import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOptionalEnv } from './env.ts';
import logger from './logger.ts';

export function readState<T>(fileName: string, fallback: T): T {
	try {
		return JSON.parse(readFileSync(statePath(fileName), 'utf-8')) as T;
	} catch (error) {
		if (!isMissingFile(error)) {
			logger.error({ error, fileName }, 'Ignoring unreadable state file');
		}
		return fallback;
	}
}

export function writeState(fileName: string, state: unknown) {
	const path = statePath(fileName);
	const temporaryPath = `${path}.tmp`;
	try {
		writeFileSync(temporaryPath, JSON.stringify(state, null, 2));
		renameSync(temporaryPath, path);
	} catch (error) {
		logger.error({ error, fileName }, 'Failed to save state file');
	}
}

function statePath(fileName: string): string {
	return join(getOptionalEnv('DATA_DIR') || '/data', fileName);
}

function isMissingFile(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
