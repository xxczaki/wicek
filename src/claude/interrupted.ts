import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOptionalEnv } from '../utils/env.ts';
import logger from '../utils/logger.ts';

export interface InterruptedRun {
	channelId: string;
	userId: string;
	pendingMessages: string[];
	resumeCount: number;
}

export function saveInterruptedRun(run: InterruptedRun) {
	try {
		writeFileSync(filePath(), JSON.stringify(run, null, 2));
		logger.info({ channelId: run.channelId }, 'Saved interrupted run');
	} catch (error) {
		logger.error({ error }, 'Failed to save interrupted run');
	}
}

export function takeInterruptedRun(): InterruptedRun | undefined {
	let raw: string;
	try {
		raw = readFileSync(filePath(), 'utf-8');
	} catch {
		return undefined;
	}

	rmSync(filePath(), { force: true });

	try {
		return JSON.parse(raw) as InterruptedRun;
	} catch (error) {
		logger.error({ error }, 'Ignoring unreadable interrupted run');
		return undefined;
	}
}

function filePath(): string {
	const dataDir = getOptionalEnv('DATA_DIR') || '/data';
	return join(dataDir, 'interrupted-run.json');
}
