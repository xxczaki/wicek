import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
	WORK_BROWSER_HOOKS,
	WORK_BROWSER_MCP,
	WORK_BROWSER_TOOL_PREFIX,
} from './work-browser.ts';

let directory: string;
let activityFile: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'work-browser-'));
	activityFile = join(directory, 'activity');
	process.env.WORK_BROWSER_ACTIVITY_FILE = activityFile;
});

afterEach(async () => {
	delete process.env.WORK_BROWSER_ACTIVITY_FILE;
	delete process.env.WORK_BROWSER_DEBUG_URL;
	await rm(directory, { recursive: true });
});

test('waits for the work browser before one of its tools runs', async () => {
	let requests = 0;
	const server = createServer((_request, response) => {
		requests++;
		response.writeHead(requests < 3 ? 503 : 200).end();
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	process.env.WORK_BROWSER_DEBUG_URL = `http://127.0.0.1:${port}`;

	try {
		assert.deepEqual(await runHook('mcp__chrome-devtools__new_page'), {});
	} finally {
		server.closeAllConnections();
		server.close();
	}

	assert.equal(requests, 3);
	assert.match(await readFile(activityFile, 'utf8'), /^\d+\n$/);
});

test('leaves the work browser asleep for other tools', async () => {
	assert.deepEqual(await runHook('Bash'), {});
	assert.deepEqual(await runHook('mcp__account-browser__new_page'), {});
	await assert.rejects(readFile(activityFile), { code: 'ENOENT' });
});

test('starts the work browser MCP server under the name the hook expects', async () => {
	const [[name, { command, args }]] = Object.entries(WORK_BROWSER_MCP);
	assert.equal(`mcp__${name}__`, WORK_BROWSER_TOOL_PREFIX);

	const client = new Client({ name: 'wicek-test', version: '0.0.0' });
	try {
		await client.connect(
			new StdioClientTransport({ command, args, stderr: 'ignore' }),
		);
		const { tools } = await client.listTools();
		assert.ok(tools.some((tool) => tool.name === 'take_screenshot'));
	} finally {
		await client.close();
	}
});

function runHook(toolName: string) {
	const hook = WORK_BROWSER_HOOKS.PreToolUse?.[0].hooks[0];
	assert.ok(hook);
	const input = {
		hook_event_name: 'PreToolUse',
		tool_name: toolName,
		tool_input: {},
	} as HookInput;
	return hook(input, undefined, { signal: new AbortController().signal });
}
