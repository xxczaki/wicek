import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { MAIL_AGENT_NAME, MAIL_AGENTS, MAIL_HOOKS } from './mail.ts';

const [guardMailAccess] = MAIL_HOOKS.PreToolUse?.[0].hooks ?? [];
const signal = new AbortController().signal;

const MAIN_THREAD = {};
const MAIL_AGENT = { agent_id: 'agent-1', agent_type: MAIL_AGENT_NAME };
const OTHER_AGENT = { agent_id: 'agent-2', agent_type: 'general-purpose' };

function preToolUse({
	toolName,
	toolInput,
	caller,
}: {
	toolName: string;
	toolInput: unknown;
	caller: Record<string, string>;
}): HookInput {
	return {
		hook_event_name: 'PreToolUse',
		tool_name: toolName,
		tool_input: toolInput,
		tool_use_id: 'tool-1',
		session_id: 'session-1',
		transcript_path: '/tmp/transcript.jsonl',
		cwd: '/app',
		...caller,
	} as HookInput;
}

async function decide({
	toolName,
	toolInput,
	caller,
}: {
	toolName: string;
	toolInput: unknown;
	caller: Record<string, string>;
}) {
	const output = await guardMailAccess(
		preToolUse({ toolName, toolInput, caller }),
		'tool-1',
		{ signal },
	);
	return 'hookSpecificOutput' in output &&
		output.hookSpecificOutput?.hookEventName === 'PreToolUse'
		? output.hookSpecificOutput.permissionDecision
		: undefined;
}

test('lets only the mail-reader agent use the mail tools', async () => {
	const search = 'mcp__mail__search_messages';

	assert.equal(
		await decide({
			toolName: search,
			toolInput: { from: 'alice' },
			caller: MAIL_AGENT,
		}),
		undefined,
	);
	assert.equal(
		await decide({
			toolName: search,
			toolInput: { from: 'alice' },
			caller: MAIN_THREAD,
		}),
		'deny',
	);
	assert.equal(
		await decide({
			toolName: search,
			toolInput: { from: 'alice' },
			caller: OTHER_AGENT,
		}),
		'deny',
	);
	assert.equal(
		await decide({
			toolName: search,
			toolInput: {},
			caller: { agent_type: MAIL_AGENT_NAME },
		}),
		'deny',
	);
});

test('keeps the mail-reader agent away from every other tool', async () => {
	for (const toolName of ['Bash', 'WebFetch', 'Write', 'Agent', 'mcp__x__y']) {
		assert.equal(
			await decide({ toolName, toolInput: {}, caller: MAIL_AGENT }),
			'deny',
		);
	}
});

test('lets the mail-reader agent read only its saved attachments', async () => {
	const read = (filePath: string) =>
		decide({
			toolName: 'Read',
			toolInput: { file_path: filePath },
			caller: MAIL_AGENT,
		});

	assert.equal(await read('/data/outbox/mail/123-invoice.pdf'), undefined);
	assert.equal(await read('/data/outbox/mail/../../repos/x/.env'), 'deny');
	assert.equal(await read('/data/outbox/mailbox.pdf'), 'deny');
	assert.equal(await read('/home/node/.claude/settings.json'), 'deny');
	assert.equal(
		await decide({ toolName: 'Read', toolInput: {}, caller: MAIL_AGENT }),
		'deny',
	);
});

test('lets the mail-reader agent hand its report back', async () => {
	assert.equal(
		await decide({
			toolName: 'SubagentHandback',
			toolInput: { result: 'summary' },
			caller: MAIL_AGENT,
		}),
		undefined,
	);
});

test('blocks other tools from reaching the mail gateway directly', async () => {
	assert.equal(
		await decide({
			toolName: 'Bash',
			toolInput: { command: 'curl -s http://IMAP.broker/search' },
			caller: MAIN_THREAD,
		}),
		'deny',
	);
	assert.equal(
		await decide({
			toolName: 'WebFetch',
			toolInput: { url: 'http://imap.broker/message' },
			caller: OTHER_AGENT,
		}),
		'deny',
	);
	assert.equal(
		await decide({
			toolName: 'Bash',
			toolInput: { command: 'curl -s https://example.com' },
			caller: MAIN_THREAD,
		}),
		undefined,
	);
});

test('gives the mail-reader agent only the mail tools and Read', () => {
	assert.deepEqual(MAIL_AGENTS[MAIL_AGENT_NAME].tools, [
		'mcp__mail__list_folders',
		'mcp__mail__search_messages',
		'mcp__mail__read_message',
		'mcp__mail__save_attachment',
		'Read',
	]);
});
