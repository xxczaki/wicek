import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { allowedTools, closePages, sanitizeCall } from './tools.ts';

describe('browser tools', () => {
	it('lists only allowed tools', () => {
		const tools = ['click', 'evaluate_script', 'take_heapsnapshot', 'fill'].map(
			(name) => ({ name, inputSchema: { type: 'object' } }) as Tool,
		);
		assert.deepEqual(
			allowedTools(tools).map(({ name }) => name),
			['click', 'fill'],
		);
	});

	it('refuses calls to other tools', () => {
		for (const name of [
			'evaluate_script',
			'list_network_requests',
			'upload_file',
		]) {
			assert.equal(sanitizeCall({ name, arguments: {} }), undefined);
		}
	});

	it('drops file paths that would point into the browser pod', () => {
		assert.deepEqual(
			sanitizeCall({
				name: 'take_screenshot',
				arguments: { filePath: '/etc/x.png', fullPage: true },
			}),
			{ name: 'take_screenshot', arguments: { fullPage: true } },
		);
	});
});

it('opens a blank tab before closing sites and leaves extension workers alone', async (t) => {
	const calls: string[] = [];
	t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
		calls.push(`${init.method} ${url.pathname}${url.search}`);
		return Response.json([
			{ type: 'page', id: 'a' },
			{ type: 'service_worker', id: 'b' },
			{ type: 'page', id: 'c' },
		]);
	});
	await closePages('http://localhost:9222');
	assert.deepEqual(calls, [
		'GET /json/list',
		'PUT /json/new?about:blank',
		'GET /json/close/a',
		'GET /json/close/c',
	]);
});

it('cleanup leaves a sleeping browser alone', async (t) => {
	const fetch = t.mock.method(globalThis, 'fetch', async () => {
		throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
	});
	await closePages('http://127.0.0.1:9222');
	assert.equal(fetch.mock.callCount(), 1);
});
