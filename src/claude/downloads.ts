import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { safeFilename } from './mail.ts';

const ACCOUNT_BROWSER_MCP_URL = process.env.ACCOUNT_BROWSER_MCP_URL;
const DOWNLOAD_DIRECTORY = join(
	process.env.DATA_DIR ?? '/data',
	'outbox',
	'browser',
);
const DOWNLOAD_REQUEST_TIMEOUT_MS = 60_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

export const DOWNLOAD_TOOLS = [
	tool(
		'list_downloads',
		'List the files the account browser has downloaded, newest first: name, size, and time.',
		{},
		() => listDownloads(),
		{ annotations: { readOnlyHint: true } },
	),
	tool(
		'save_download',
		`Copy one downloaded file to ${DOWNLOAD_DIRECTORY} and return its path. Get the name from list_downloads.`,
		{ name: z.string().describe('File name from list_downloads') },
		({ name }) => saveDownload(name),
	),
];

export async function listDownloads() {
	try {
		const response = await requestBrowser('/downloads');
		return textResult(await response.text(), !response.ok);
	} catch (error) {
		return unreachable(error);
	}
}

export async function saveDownload(name: string) {
	try {
		const response = await requestBrowser(
			`/downloads/${encodeURIComponent(name)}`,
		);
		if (!response.ok) return textResult(await response.text(), true);

		const body = Buffer.from(await response.arrayBuffer());
		if (body.length > MAX_DOWNLOAD_BYTES) {
			return textResult(
				`Download is too large (${body.length} bytes, limit ${MAX_DOWNLOAD_BYTES})`,
				true,
			);
		}
		const path = join(DOWNLOAD_DIRECTORY, safeFilename(name));
		await mkdir(DOWNLOAD_DIRECTORY, { recursive: true });
		await writeFile(path, body);
		return textResult(JSON.stringify({ path, bytes: body.length }), false);
	} catch (error) {
		return unreachable(error);
	}
}

function requestBrowser(path: string): Promise<Response> {
	if (!ACCOUNT_BROWSER_MCP_URL) {
		throw new Error('the account browser is not configured');
	}
	return fetch(new URL(path, ACCOUNT_BROWSER_MCP_URL), {
		signal: AbortSignal.timeout(DOWNLOAD_REQUEST_TIMEOUT_MS),
	});
}

function textResult(text: string, isError: boolean) {
	return { content: [{ type: 'text' as const, text }], isError };
}

function unreachable(error: unknown) {
	const message = error instanceof Error ? error.message : String(error);
	return textResult(`Account browser unreachable: ${message}`, true);
}
