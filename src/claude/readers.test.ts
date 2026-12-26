import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {
	HookInput,
	SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import { askReader, READER_HOOKS } from './readers.ts';

const READERS = [
	{ name: 'bank', description: '', url: 'http://bank.test' },
	{
		name: 'health',
		description: '',
		url: 'http://health.test',
		shareAnswers: true,
	},
];

test('ends the turn unless the reader shares its answers', async (context) => {
	process.env.READERS = JSON.stringify(READERS);
	context.after(() => delete process.env.READERS);
	const [matcher] = READER_HOOKS.PostToolUse ?? [];
	assert.equal(matcher.matcher, 'mcp__readers__ask_reader');

	const [hook] = matcher.hooks;
	const finish = (reader: string) =>
		hook(
			{ hook_event_name: 'PostToolUse', tool_input: { reader } } as HookInput,
			'tool-1',
			{ signal: new AbortController().signal },
		) as Promise<SyncHookJSONOutput>;
	assert.equal((await finish('bank')).continue, false);
	assert.equal((await finish('health')).continue, undefined);
	assert.equal(READER_HOOKS.PostToolUseFailure, undefined);
});

test('returns only shared answers to the agent', async (context) => {
	process.env.READERS = JSON.stringify(READERS);
	context.after(() => delete process.env.READERS);
	context.mock.method(globalThis, 'fetch', async () =>
		Response.json({ answer: 'the answer' }),
	);
	const delivered: string[] = [];
	const deliver = ({ reader }: { reader: string }) => delivered.push(reader);

	const health = await askReader('health', 'How did I sleep?', 'dm:1', deliver);
	const bank = await askReader('bank', 'Balance?', 'dm:1', deliver);

	assert.equal(health.content[0].text, 'the answer');
	assert.doesNotMatch(bank.content[0].text, /the answer/);
	assert.deepEqual(delivered, ['bank']);
});
