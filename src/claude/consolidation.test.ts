import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Client } from 'discord.js';
import { beginConversation, endConversation } from './activity.ts';
import type { StreamAgentOptions } from './agent.ts';
import type { AgentEvent } from './events.ts';

const HOUR_MS = 60 * 60 * 1000;
const longAgo = Date.now() - 3 * HOUR_MS;

process.env.ALLOWED_USER_IDS = 'user-1';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'wicek-consolidation-'));
writeFileSync(
	join(process.env.DATA_DIR, 'sessions.json'),
	JSON.stringify({
		'dm:big': { sessionId: 'big', lastUsed: longAgo },
		'dm:small': { sessionId: 'small', lastUsed: longAgo },
		'cron:webhook-github': { sessionId: 'job', lastUsed: longAgo },
	}),
);

const { sweep } = await import('./consolidation.ts');
const { clearSession, getSession, pendingConsolidation, setSession } =
	await import('./sessions.ts');

const client = {
	users: { fetch: async () => ({ send: async () => ({}) }) },
} as unknown as Client;

function recordingAgent(contextTokens: Record<string, number> = {}) {
	const calls: StreamAgentOptions[] = [];
	const agent = async function* (
		options: StreamAgentOptions,
	): AsyncGenerator<AgentEvent> {
		calls.push(options);
		const sessionId = options.sessionId ?? '';
		yield { type: 'context', tokens: contextTokens[sessionId] ?? 1_000 };
		yield { type: 'result', sessionId, cost: 0, turns: 1, text: 'NO_CHANGES' };
	};
	return { agent, calls };
}

test('compacts only large chats, and limits what job passes can use', async () => {
	const { agent, calls } = recordingAgent({ big: 200_000, job: 200_000 });
	await sweep(client, agent);

	assert.deepEqual(
		calls.map(({ sessionId, prompt }) => [sessionId, prompt === '/compact']),
		[
			['big', false],
			['big', true],
			['small', false],
			['job', false],
		],
	);
	const jobPass = calls[3];
	assert.match(jobPass.prompt, /background job/);
	assert.equal(jobPass.tools?.includes('Bash'), false);
	assert.ok(calls.every(({ withoutMcp }) => withoutMcp));
	assert.deepEqual(pendingConsolidation(2 * HOUR_MS), []);
});

test('a cleared conversation still gets its memory pass, without waiting', async () => {
	setSession('dm:cleared', 'session-1');
	clearSession('dm:cleared');
	assert.equal(getSession('dm:cleared'), undefined);

	const { agent, calls } = recordingAgent({ 'session-1': 200_000 });
	await sweep(client, agent);
	assert.deepEqual(
		calls.map(({ sessionId }) => sessionId),
		['session-1'],
	);

	await sweep(client, agent);
	assert.equal(calls.length, 1);
});

test('a pass stopped by a new message is retried later', async () => {
	setSession('dm:busy', 'busy');
	clearSession('dm:busy');
	const interrupted = async function* (
		options: StreamAgentOptions,
	): AsyncGenerator<AgentEvent> {
		const begun = beginConversation('cleared:busy');
		assert.equal(options.abortController?.signal.aborted, true);
		begun.then(() => endConversation('cleared:busy'));
	};
	await sweep(client, interrupted);

	assert.deepEqual(
		pendingConsolidation(2 * HOUR_MS).map(({ sessionId }) => sessionId),
		['busy'],
	);
});
