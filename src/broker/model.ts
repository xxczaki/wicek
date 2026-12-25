import { type ProxyRequest, ReplyError } from './proxy.ts';

const MESSAGES_PATH = '/v1/messages';
const MAX_MODEL_CALL_BYTES = 32 * 1024 * 1024;
const INLINE_SOURCE_TYPES: unknown[] = ['base64', 'content', 'text'];
// Anthropic's own tools have dated types such as web_fetch_20250910. Tools the
// client runs have no type or "custom".
const ANTHROPIC_TOOL_TYPE = /^(?:mcp_toolset|\w+_\d{8})$/;

/**
 * Refuses model calls that could make Anthropic's servers contact another host.
 *
 * Returns the body to send on. It's built from what was checked, not the client's bytes, so
 * repeated keys can't show Anthropic something this didn't see.
 */
export async function checkModelCall(request: ProxyRequest): Promise<string> {
	if (request.method !== 'POST' || pathOf(request) !== MESSAGES_PATH) {
		throw refused('Only model calls are allowed');
	}
	if (request.headers['content-encoding'] !== undefined) {
		throw refused('Encoded bodies are not allowed');
	}
	const body = parseBody(await request.readBody(MAX_MODEL_CALL_BYTES));
	// Its edits have dated types too, but they only trim the conversation
	const { context_management: _, ...inspected } = body;
	inspect(inspected);
	return JSON.stringify(body);
}

// Tools can also be declared inside messages, so look at every object
function inspect(body: object) {
	const pending: unknown[] = [body];
	while (pending.length > 0) {
		const value = pending.pop();
		if (typeof value !== 'object' || value === null) continue;
		for (const child of Object.values(value)) pending.push(child);
		if (Array.isArray(value)) continue;

		const { type, source } = value as Record<string, unknown>;
		if (Object.hasOwn(value, 'mcp_servers')) {
			throw refused('MCP servers are not allowed');
		}
		if (typeof type === 'string' && ANTHROPIC_TOOL_TYPE.test(type)) {
			throw refused(`The ${type} tool is not allowed`);
		}
		if (
			isObject(source) &&
			!INLINE_SOURCE_TYPES.includes((source as { type?: unknown }).type)
		) {
			throw refused('Only inline images and documents are allowed');
		}
	}
}

function parseBody(raw: Buffer): Record<string, unknown> {
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
	} catch {
		throw refused('The body is not valid JSON');
	}
	if (!isObject(body)) throw refused('The body is not an object');
	return body as Record<string, unknown>;
}

function isObject(value: unknown): value is object {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pathOf({ path }: ProxyRequest): string {
	return path.split('?')[0];
}

function refused(reason: string): ReplyError {
	return new ReplyError(403, reason);
}
