import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import {
	ACCOUNT_AGENT_NAME,
	ACCOUNT_HOOKS,
	loginPage,
	releaseBrowser,
} from './logins.ts';

const [guardAccountAccess] = ACCOUNT_HOOKS.PreToolUse?.[0].hooks ?? [];
const signal = new AbortController().signal;

const MAIN_THREAD = {};
const ACCOUNT_AGENT = { agent_id: 'agent-1', agent_type: ACCOUNT_AGENT_NAME };
const NAVIGATE = 'mcp__account-browser__navigate_page';
const FILL = 'mcp__account-browser__fill';
const WORK_FILL = 'mcp__chrome-devtools__fill';

async function decide(
	toolName: string,
	toolInput: unknown,
	caller: Record<string, string>,
) {
	const output = await guardAccountAccess(
		{
			hook_event_name: 'PreToolUse',
			tool_name: toolName,
			tool_input: toolInput,
			tool_use_id: 'tool-1',
			session_id: 'session-1',
			transcript_path: '/tmp/transcript.jsonl',
			cwd: '/app',
			...caller,
		} as HookInput,
		'tool-1',
		{ signal },
	);
	return 'hookSpecificOutput' in output &&
		output.hookSpecificOutput?.hookEventName === 'PreToolUse'
		? output.hookSpecificOutput.permissionDecision
		: undefined;
}

test('keeps the account-browser agent on listed domains', async () => {
	for (const url of [
		'https://evil.example/?data=1',
		'https://www.check24.de/',
		'http://www.check24.de/',
		'not a url',
	]) {
		assert.equal(await decide(NAVIGATE, { url }, ACCOUNT_AGENT), 'deny');
	}
	assert.equal(
		await decide(NAVIGATE, { type: 'back' }, ACCOUNT_AGENT),
		undefined,
	);
});

test('limits the account-browser agent to browser tools', async () => {
	for (const toolName of [
		'Bash',
		'WebFetch',
		'mcp__account-browser__evaluate_script',
		'mcp__chrome-devtools__navigate_page',
	]) {
		assert.equal(await decide(toolName, {}, ACCOUNT_AGENT), 'deny');
	}
});

test('keeps logins away from other agents', async () => {
	const input = { uid: '1', value: 'WICEK_LOGIN_abc123_PASSWORD' };

	assert.equal(await decide(FILL, input, ACCOUNT_AGENT), undefined);
	assert.equal(await decide(FILL, input, MAIN_THREAD), 'deny');
	assert.equal(await decide(WORK_FILL, input, MAIN_THREAD), 'deny');
	assert.equal(
		await decide(WORK_FILL, { uid: '1', value: 'hello' }, MAIN_THREAD),
		undefined,
	);
	assert.equal(
		await decide(NAVIGATE, { url: 'https://example.com/' }, MAIN_THREAD),
		'deny',
	);
	assert.equal(
		await decide('Edit', { new_string: input.value }, MAIN_THREAD),
		undefined,
	);
	assert.equal(
		await decide('mcp__logins__get_login_quota', {}, MAIN_THREAD),
		undefined,
	);
	assert.equal(
		await decide('mcp__logins__get_login_quota', {}, { agent_id: 'other' }),
		'deny',
	);
	assert.equal(
		await decide('mcp__logins__list_logins', {}, MAIN_THREAD),
		undefined,
	);
	assert.equal(
		await decide('mcp__logins__list_logins', {}, { agent_id: 'other' }),
		'deny',
	);
	assert.equal(
		await decide('mcp__logins__get_login', {}, ACCOUNT_AGENT),
		undefined,
	);
	assert.equal(await decide('mcp__logins__get_login', {}, MAIN_THREAD), 'deny');
	assert.equal(
		await decide('mcp__logins__list_logins', {}, ACCOUNT_AGENT),
		undefined,
	);
	assert.equal(
		await decide(
			'Bash',
			{ command: 'curl http://logins.broker/list' },
			MAIN_THREAD,
		),
		'deny',
	);
});

test('searches and pages login metadata without exposing placeholders', () => {
	const first = { item: 'a', title: 'Shop', domains: ['example.com'] };
	const second = { ...first, item: 'b' };
	const logins = [
		second,
		{ ...first, placeholders: { password: 'hidden' } },
		{ item: 'c', title: 'Other', domains: [] },
	];
	assert.deepEqual(loginPage(logins, 'EXAMPLE', 0, 1), {
		logins: [first],
		total: 2,
		nextOffset: 1,
	});
	assert.deepEqual(loginPage(logins, 'shop', 1, 1), {
		logins: [second],
		total: 2,
		nextOffset: null,
	});
	assert.deepEqual(loginPage(logins, 'missing').logins, []);
});

afterEach(() => releaseBrowser('session-1'));

test('only the current account agent can use or release the browser', async () => {
	const other = { ...ACCOUNT_AGENT, agent_id: 'agent-2' };
	const [stop] = ACCOUNT_HOOKS.SubagentStop?.[0].hooks ?? [];
	const finish = (agent_id: string) =>
		stop(
			{
				hook_event_name: 'SubagentStop',
				agent_id,
				session_id: 'session-1',
			} as HookInput,
			undefined,
			{ signal },
		);
	assert.equal(await decide(FILL, {}, ACCOUNT_AGENT), undefined);
	await finish(other.agent_id);
	await releaseBrowser('unrelated');
	assert.equal(await decide(FILL, {}, other), 'deny');
	assert.equal(await decide('mcp__logins__get_login', {}, other), 'deny');
	await finish(ACCOUNT_AGENT.agent_id);
	assert.equal(await decide(FILL, {}, other), undefined);
});
