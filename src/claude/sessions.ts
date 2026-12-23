import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOptionalEnv } from '../utils/env.ts';
import logger from '../utils/logger.ts';

interface SessionEntry {
	sessionId: string;
	lastUsed: number;
	lastConsolidated?: number;
}

const JOB_PREFIX = 'cron:';
const CLEARED_PREFIX = 'cleared:';

const sessions = new Map<string, SessionEntry>();
let isLoaded = false;

function filePath(): string {
	const dataDir = getOptionalEnv('DATA_DIR') || '/data';
	return join(dataDir, 'sessions.json');
}

function load() {
	if (isLoaded) return;
	isLoaded = true;

	try {
		const raw = readFileSync(filePath(), 'utf-8');
		const entries = JSON.parse(raw) as Record<string, SessionEntry>;
		for (const [key, entry] of Object.entries(entries)) {
			sessions.set(key, entry);
		}
		logger.info({ count: sessions.size }, 'Loaded session mappings');
	} catch {
		// File doesn't exist yet
	}
}

function save() {
	const obj: Record<string, SessionEntry> = {};
	for (const [key, entry] of sessions) {
		obj[key] = entry;
	}

	const tmp = `${filePath()}.tmp`;
	try {
		writeFileSync(tmp, JSON.stringify(obj, null, 2));
		renameSync(tmp, filePath());
	} catch (error) {
		logger.error({ error }, 'Failed to save session mappings');
	}
}

export function directMessageKey(userId: string): string {
	return `dm:${userId}`;
}

export function jobSessionKey(jobName: string): string {
	return `${JOB_PREFIX}${jobName}`;
}

export function isJobSession(key: string): boolean {
	return key.startsWith(JOB_PREFIX);
}

export function isChatSession(key: string): boolean {
	return !isJobSession(key) && !key.startsWith(CLEARED_PREFIX);
}

export function getSession(key: string): string | undefined {
	load();
	return sessions.get(key)?.sessionId;
}

export function setSession(key: string, sessionId: string) {
	load();
	sessions.set(key, { sessionId, lastUsed: Date.now() });
	save();
}

export function clearSession(key: string) {
	load();
	const entry = sessions.get(key);
	if (!entry) return;

	sessions.delete(key);
	if (isDirty(entry)) {
		sessions.set(`${CLEARED_PREFIX}${entry.sessionId}`, entry);
	}
	save();
}

export function pendingConsolidation(
	idleMs: number,
): Array<{ key: string; sessionId: string }> {
	load();
	const now = Date.now();
	const pending: Array<{ key: string; sessionId: string }> = [];
	for (const [key, entry] of sessions) {
		const isIdle =
			key.startsWith(CLEARED_PREFIX) || now - entry.lastUsed > idleMs;
		if (isIdle && isDirty(entry))
			pending.push({ key, sessionId: entry.sessionId });
	}
	return pending;
}

export function markConsolidated(key: string) {
	load();
	const entry = sessions.get(key);
	if (!entry) return;

	if (key.startsWith(CLEARED_PREFIX)) sessions.delete(key);
	else entry.lastConsolidated = Date.now();
	save();
}

export function flushSessions() {
	if (isLoaded) save();
}

function isDirty(entry: SessionEntry): boolean {
	return entry.lastUsed > (entry.lastConsolidated ?? 0);
}
