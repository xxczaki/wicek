import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	beginConversation,
	endConversation,
	runMaintenance,
} from './activity.ts';

test('a new message stops maintenance on its conversation and waits for it', async () => {
	const steps: string[] = [];
	const maintenance = runMaintenance('dm:1', async ({ signal }) => {
		await new Promise((resolve) => signal.addEventListener('abort', resolve));
		await new Promise(setImmediate);
		steps.push('maintenance stopped');
	});

	await beginConversation('dm:1');
	steps.push('conversation started');
	await maintenance;
	endConversation('dm:1');

	assert.deepEqual(steps, ['maintenance stopped', 'conversation started']);
});

test('other conversations leave maintenance alone', async () => {
	await runMaintenance('dm:1', async ({ signal }) => {
		await beginConversation('thread:2');
		endConversation('thread:2');
		assert.equal(signal.aborted, false);
	});
});

test('skips maintenance while the conversation is running', async () => {
	await beginConversation('dm:1');
	let didRun = false;
	await runMaintenance('dm:1', async () => {
		didRun = true;
	});
	endConversation('dm:1');

	assert.equal(didRun, false);
});
