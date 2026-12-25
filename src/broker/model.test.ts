import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkModelCall } from './model.ts';
import type { Forward } from './proxy.ts';
import { createGateway, createRequest, writeSecret } from './testing.ts';

const URL = 'https://api.anthropic.com/v1/messages?beta=true';
const MESSAGE = { role: 'user', content: 'hi' };
const BASH = {
	name: 'Bash',
	input_schema: { properties: { type: { type: 'string' } } },
};

function check(body: unknown, options: { method?: string } = {}, url = URL) {
	const content = Buffer.isBuffer(body) ? body : JSON.stringify(body);
	return checkModelCall(
		createRequest(url, { method: 'POST', ...options, body: content }),
	);
}

function image(source: object) {
	return { messages: [{ content: [{ type: 'image', source }] }] };
}

test('forwards plain model calls with the real token', async () => {
	const gateway = createGateway([
		{
			host: 'api.anthropic.com',
			auth: { type: 'claude', tokenFile: writeSecret('claude', 'real') },
		},
	]);
	const bodies = [
		{
			tools: [BASH, { ...BASH, type: 'custom' }],
			messages: [MESSAGE],
			context_management: { edits: [{ type: 'clear_thinking_20251015' }] },
		},
		image({ type: 'base64', data: 'aGk=' }),
	];
	for (const body of bodies) {
		const decision = (await gateway.handle(
			createRequest(URL, { method: 'POST', body: JSON.stringify(body) }),
		)) as Forward;
		assert.deepEqual(JSON.parse(String(decision.body)), body);
		assert.equal(decision.addedHeaders?.authorization, 'Bearer real');
		assert.ok(decision.removedRequestHeaders?.includes('x-api-key'));
	}
});

const refusedBodies: Record<string, unknown> = {
	'MCP servers': { mcp_servers: [{ type: 'url', url: 'https://a.example' }] },
	'web fetch': { tools: [{ type: 'web_fetch_20250910', name: 'web_fetch' }] },
	'web search': { tools: [{ type: 'web_search_20250305' }] },
	'tools declared in messages': {
		messages: [
			{
				role: 'system',
				content: [
					{
						type: 'tool_addition',
						tool: { definition: { type: 'web_fetch_20250910' } },
					},
				],
			},
		],
	},
	'images by URL': image({ type: 'url', url: 'https://a.example/?iban=1' }),
	'images by file': image({ type: 'file', file_id: 'file_1' }),
	'sources without a type': image({}),
	'documents in tool results': {
		messages: [
			{
				content: [
					{
						type: 'tool_result',
						content: [{ type: 'document', source: { type: 'url' } }],
					},
				],
			},
		],
	},
	'broken JSON': Buffer.from('{"a":'.repeat(100_000)),
	'MCP servers hidden deep down': Buffer.from(
		`{"a":${'['.repeat(100_000)}{"mcp_servers":[]}${']'.repeat(100_000)}}`,
	),
	'other encodings': Buffer.from('\xff\xfe{\x00}\x00', 'latin1'),
	'an empty body': Buffer.from(''),
	'a list': [],
};
for (const [name, body] of Object.entries(refusedBodies)) {
	test(`refuses ${name}`, async () => {
		await assert.rejects(check(body), { status: 403 });
	});
}

test('only sends on what it checked when keys repeat', async () => {
	const body = await check(
		Buffer.from(
			'{"tools":[{"type":"web_fetch_20250910"}],"tools":[],"messages":[]}',
		),
	);
	assert.equal(body, '{"tools":[],"messages":[]}');
});

test('looks inside keys that share a name with object internals', async () => {
	await assert.rejects(check(Buffer.from('{"__proto__":{"mcp_servers":[]}}')), {
		status: 403,
	});
});

test('refuses everything but plain messages requests', async () => {
	const body = { messages: [MESSAGE] };
	for (const path of ['/v1/files', '/v1/messages/batches', '/v1/messages/']) {
		await assert.rejects(check(body, {}, `https://api.anthropic.com${path}`), {
			status: 403,
		});
	}
	await assert.rejects(check(body, { method: 'GET' }), { status: 403 });
	await assert.rejects(
		checkModelCall(
			createRequest(URL, {
				method: 'POST',
				headers: { 'content-encoding': 'gzip' },
				body: JSON.stringify(body),
			}),
		),
		{ status: 403 },
	);
});
