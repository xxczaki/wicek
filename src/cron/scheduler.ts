import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from 'discord.js';
import { type ScheduledTask, schedule, validate } from 'node-cron';
import { streamAgent } from '../claude/agent.ts';
import { jobSessionKey, setSession } from '../claude/sessions.ts';
import { sendDirectMessage } from '../stream/discord.ts';
import logger from '../utils/logger.ts';
import {
	type JobDef,
	listTrackedJobs,
	type TrackedJob,
	trackJob,
	untrackJob,
	updateTrackedJob,
} from './tracked-jobs.ts';

export interface CronJobDef extends JobDef {
	schedule: string;
	timezone?: string;
}

export const JOB_TIMEOUT_MS = 3 * 60 * 60_000; // 3 hours
const JOB_TIMEOUT_REASON =
	'It was still running after 3 hours, so I stopped it.';

const SUSPEND_REASON = 'Wicek is restarting';
const MAX_JOB_RESUMES = 2;

const tasks: ScheduledTask[] = [];
let isSuspended = false;
const runningJobs = new Map<AbortController, string>();

function loadCronConfig(configPath: string): CronJobDef[] {
	try {
		const raw = readFileSync(configPath, 'utf-8');
		return JSON.parse(raw) as CronJobDef[];
	} catch (error) {
		logger.warn({ error, configPath }, 'Failed to load cron config');
		return [];
	}
}

export async function executeJob(
	job: JobDef,
	client: Client,
	agent: typeof streamAgent = streamAgent,
	tracked: TrackedJob = trackJob(job),
) {
	if (isSuspended) return;
	logger.info({ name: job.name }, 'Executing job');

	const controller = new AbortController();
	const timeout = setTimeout(
		() => controller.abort(JOB_TIMEOUT_REASON),
		JOB_TIMEOUT_MS,
	);
	runningJobs.set(controller, job.name);

	let failure: string | undefined;
	let text = '';

	try {
		const events = agent({
			prompt: tracked.sessionId ? buildResumePrompt(job) : job.prompt,
			sessionId: tracked.sessionId,
			withoutMcp: job.withoutMcp,
			abortController: controller,
		});

		for await (const event of events) {
			if (event.type === 'text') {
				text += event.content;
			} else if (event.type === 'session') {
				updateTrackedJob({ ...tracked, sessionId: event.sessionId });
			} else if (event.type === 'result') {
				setSession(jobSessionKey(job.name), event.sessionId);
				if (event.text) text = event.text;
			} else if (event.type === 'error') {
				failure = event.message;
				break;
			}
		}
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	} finally {
		clearTimeout(timeout);
		runningJobs.delete(controller);
	}

	if (controller.signal.reason === SUSPEND_REASON) return;

	if (controller.signal.aborted) {
		if (controller.signal.reason !== JOB_TIMEOUT_REASON) {
			logger.info({ name: job.name }, 'Job stopped by the user');
			untrackJob(tracked.id);
			return;
		}
		failure = JOB_TIMEOUT_REASON;
	}

	if (!failure && !text) {
		failure = 'The agent completed without producing a response.';
	}
	if (failure) logger.error({ name: job.name, reason: failure }, 'Job failed');

	try {
		await sendDirectMessage(
			client,
			job.targetUserId,
			failure ? describeFailure(job, failure) : text,
		);
		logger.info({ name: job.name, failed: Boolean(failure) }, 'Job delivered');
	} catch (error) {
		logger.error({ error, name: job.name }, 'Job delivery failed');
	}
	untrackJob(tracked.id);
}

// Suspended jobs stay tracked on disk, so the next start can resume them
export function suspendJobs() {
	isSuspended = true;
	for (const controller of runningJobs.keys()) controller.abort(SUSPEND_REASON);
}

export async function resumeJobs(
	client: Client,
	agent: typeof streamAgent = streamAgent,
) {
	for (const interrupted of listTrackedJobs()) {
		const { job, startedAtMs, resumeCount } = interrupted;
		if (
			resumeCount >= MAX_JOB_RESUMES ||
			Date.now() - startedAtMs > JOB_TIMEOUT_MS
		) {
			untrackJob(interrupted.id);
			await sendDirectMessage(
				client,
				job.targetUserId,
				describeFailure(job, "A restart cut it off, and I'm not resuming it."),
			).catch((error) =>
				logger.error({ error, name: job.name }, 'Job delivery failed'),
			);
			continue;
		}

		const resumed = { ...interrupted, resumeCount: resumeCount + 1 };
		updateTrackedJob(resumed);
		logger.info({ name: job.name }, 'Resuming interrupted job');
		await executeJob(job, client, agent, resumed);
	}
}

export function stopRunningJobs(): string[] {
	const names = [...runningJobs.values()];
	for (const controller of runningJobs.keys()) controller.abort();
	return names;
}

export function initCronScheduler(client: Client, configPath?: string) {
	const path = configPath || join(process.cwd(), 'cron.json');
	const jobs = loadCronConfig(path);

	if (jobs.length === 0) {
		logger.info('No cron jobs configured');
		return;
	}

	for (const job of jobs) {
		if (!validate(job.schedule)) {
			logger.error(
				{ name: job.name, schedule: job.schedule },
				'Invalid cron schedule',
			);
			continue;
		}

		const task = schedule(
			job.schedule,
			() => {
				executeJob(job, client).catch((error) => {
					logger.error({ error, name: job.name }, 'Cron execution error');
				});
			},
			{
				timezone: job.timezone || 'UTC',
			},
		);

		tasks.push(task);
		logger.info(
			{ name: job.name, schedule: job.schedule, timezone: job.timezone },
			'Scheduled cron job',
		);
	}
}

export function stopCronScheduler() {
	for (const task of tasks) {
		task.stop();
	}
	tasks.length = 0;
}

function buildResumePrompt(job: JobDef): string {
	return `Wicek restarted while you were working on this job, most likely because of a deploy. Pick up where you left off. Check what already happened (pushes, deploys, clicks, sent messages) before repeating any action. The job was:\n\n${job.prompt}`;
}

function describeFailure(job: JobDef, reason: string): string {
	return [
		`⚠️ Job \`${job.name}\` failed.`,
		'',
		reason,
		'',
		'No result was delivered. Check Wicek authentication and logs.',
	].join('\n');
}
