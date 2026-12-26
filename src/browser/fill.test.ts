import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { callAndFill } from './fill.ts';

const USERNAME = 'WICEK_LOGIN_abc123_USERNAME@wicek.invalid';
const PASSWORD = 'WICEK_LOGIN_abc123_PASSWORD';
const done: CallToolResult = { content: [{ type: 'text', text: 'Filled' }] };

test('returns once the login is in the page', async () => {
	const steps: unknown[] = [];
	const elements = [
		{ uid: '1', value: USERNAME },
		{ uid: '2', value: PASSWORD },
		{ uid: '3', value: 'Berlin' },
	];
	const result = await callAndFill(
		{ name: 'fill_form', arguments: { elements } },
		async () => {
			steps.push('typed');
			return done;
		},
		async (placeholders) => {
			steps.push(placeholders);
			return undefined;
		},
	);
	assert.deepEqual(steps, ['typed', [USERNAME, PASSWORD]]);
	assert.equal(result.isError, undefined);
	assert.equal(result.content.length, 2);
});

test('reports a login that was not filled in', async () => {
	const result = await callAndFill(
		{ name: 'fill', arguments: { uid: '1', value: PASSWORD } },
		async () => done,
		async () => '1Password: timed out',
	);
	assert.equal(result.isError, true);
	assert.match(JSON.stringify(result.content), /1Password: timed out/);
});

test('refuses to submit or mix placeholders with other text', async () => {
	for (const args of [
		{ text: PASSWORD, submitKey: 'Enter' },
		{ text: `x${PASSWORD}` },
		{ value: 'WICEK_LOGIN_abc123_OTP' },
	]) {
		const result = await callAndFill(
			{ name: 'type_text', arguments: args },
			() => assert.fail('must not type'),
		);
		assert.equal(result.isError, true);
	}
});

test('leaves other calls alone', async () => {
	const noWait = () => assert.fail('must not wait');
	const call = { name: 'click', arguments: { uid: '1' } };
	assert.equal(await callAndFill(call, async () => done, noWait), done);

	const failed = { ...done, isError: true };
	const fill = { name: 'fill', arguments: { uid: '1', value: PASSWORD } };
	assert.equal(await callAndFill(fill, async () => failed, noWait), failed);
});
