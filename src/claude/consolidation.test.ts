import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Client } from 'discord.js';
import type { StreamAgentOptions } from './agent.ts';
import type { AgentEvent } from './events.ts';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'wicek-consolidation-'));
writeFileSync(
	join(process.env.DATA_DIR, 'sessions.json'),
	JSON.stringify({
		'dm:1': { sessionId: 'chat', lastUsed: 1 },
		'cron:webhook-github': { sessionId: 'job', lastUsed: 1 },
	}),
);

const { sweep } = await import('./consolidation.ts');
const { clearSession, getSession, setSession } = await import('./sessions.ts');

const calls: StreamAgentOptions[] = [];
async function* agent(options: StreamAgentOptions): AsyncGenerator<AgentEvent> {
	calls.push(options);
	yield {
		type: 'result',
		sessionId: options.sessionId ?? '',
		cost: 0,
		turns: 1,
		text: 'NO_CHANGES',
	};
}

test('job memory passes get only file tools, and no pass gets MCP servers', async () => {
	calls.length = 0;
	await sweep({} as Client, agent);

	const [chat, job] = calls;
	assert.equal(chat.tools, undefined);
	assert.deepEqual(job.tools, ['Read', 'Write', 'Edit', 'Glob', 'Grep']);
	assert.match(job.prompt, /background job/);
	assert.ok(chat.withoutMcp && job.withoutMcp);
});

test('a cleared conversation still gets one memory pass, without waiting', async () => {
	calls.length = 0;
	setSession('dm:2', 'cleared-session');
	clearSession('dm:2');
	assert.equal(getSession('dm:2'), undefined);

	await sweep({} as Client, agent);
	await sweep({} as Client, agent);

	assert.deepEqual(
		calls.map(({ sessionId }) => sessionId),
		['cleared-session'],
	);
});
