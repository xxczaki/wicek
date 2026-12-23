import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import type { Client } from 'discord.js';
import type { StreamAgentOptions } from '../claude/agent.ts';
import type { AgentEvent } from '../claude/events.ts';
import { executeJob, resumeJobs, suspendJobs } from './scheduler.ts';
import {
	listTrackedJobs,
	trackJob,
	untrackJob,
	updateTrackedJob,
} from './tracked-jobs.ts';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'wicek-resume-'));

const job = {
	name: 'webhook-grafana',
	prompt: 'Triage the alert',
	targetUserId: 'user-1',
	withoutMcp: true,
};

beforeEach(() => {
	for (const { id } of listTrackedJobs()) untrackJob(id);
});

function createClient() {
	const sent: string[] = [];
	const client = {
		users: {
			fetch: async () => ({
				send: async ({ content }: { content: string }) => sent.push(content),
			}),
		},
	} as unknown as Client;
	return { client, sent };
}

function recordingAgent() {
	const calls: StreamAgentOptions[] = [];
	const agent = async function* (
		options: StreamAgentOptions,
	): AsyncGenerator<AgentEvent> {
		calls.push(options);
		yield { type: 'text', content: 'All good' };
	};
	return { agent, calls };
}

test('resumes a started job in its session and a queued one from scratch', async () => {
	const { client, sent } = createClient();
	const { agent, calls } = recordingAgent();
	updateTrackedJob({ ...trackJob(job), sessionId: 'session-1' });
	trackJob({ ...job, name: 'queued' });

	await resumeJobs(client, agent);

	assert.equal(calls[0].sessionId, 'session-1');
	assert.match(calls[0].prompt, /restarted.*Triage the alert/s);
	assert.equal(calls[0].withoutMcp, true);
	assert.equal(calls[1].sessionId, undefined);
	assert.equal(calls[1].prompt, 'Triage the alert');
	assert.deepEqual(sent, ['All good', 'All good']);
	assert.deepEqual(listTrackedJobs(), []);
});

test('gives up on old or repeatedly interrupted jobs and says so', async () => {
	const { client, sent } = createClient();
	const { agent, calls } = recordingAgent();
	updateTrackedJob({ ...trackJob(job), resumeCount: 2 });
	updateTrackedJob({ ...trackJob(job), startedAtMs: 0 });

	await resumeJobs(client, agent);

	assert.equal(calls.length, 0);
	assert.equal(sent.length, 2);
	assert.match(sent[0], /not resuming/);
	assert.deepEqual(listTrackedJobs(), []);
});

test('a shutdown stops jobs quietly and keeps them for the next start', async () => {
	const { client, sent } = createClient();
	const run = executeJob(job, client, async function* ({ abortController }) {
		yield { type: 'session', sessionId: 'session-2' };
		await new Promise((resolve) =>
			abortController?.signal.addEventListener('abort', resolve),
		);
	});
	await new Promise(setImmediate);

	suspendJobs();
	await run;
	await executeJob({ ...job, name: 'late' }, client, recordingAgent().agent);

	assert.deepEqual(sent, []);
	assert.deepEqual(
		listTrackedJobs().map(({ job: { name }, sessionId }) => [name, sessionId]),
		[
			['webhook-grafana', 'session-2'],
			['late', undefined],
		],
	);
});
