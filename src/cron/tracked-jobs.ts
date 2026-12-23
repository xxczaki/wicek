import { randomUUID } from 'node:crypto';
import { readState, writeState } from '../utils/state.ts';

export interface JobDef {
	name: string;
	prompt: string;
	targetUserId: string;
	withoutMcp?: boolean;
}

export interface TrackedJob {
	id: string;
	job: JobDef;
	startedAtMs: number;
	resumeCount: number;
	sessionId?: string;
}

const FILE_NAME = 'jobs.json';

export function trackJob(job: JobDef): TrackedJob {
	const tracked = {
		id: randomUUID(),
		job,
		startedAtMs: Date.now(),
		resumeCount: 0,
	};
	updateTrackedJob(tracked);
	return tracked;
}

export function updateTrackedJob(tracked: TrackedJob) {
	const others = listTrackedJobs().filter(({ id }) => id !== tracked.id);
	writeState(FILE_NAME, [...others, tracked]);
}

export function untrackJob(id: string) {
	writeState(
		FILE_NAME,
		listTrackedJobs().filter((tracked) => tracked.id !== id),
	);
}

export function listTrackedJobs(): TrackedJob[] {
	return readState<TrackedJob[]>(FILE_NAME, []);
}
