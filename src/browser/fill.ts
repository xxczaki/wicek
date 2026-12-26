import type {
	CallToolRequest,
	CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';

const PLACEHOLDER_PREFIX = 'WICEK_LOGIN_';
const PLACEHOLDER =
	/^WICEK_LOGIN_[a-z0-9]+_(?:USERNAME@wicek\.invalid|PASSWORD)$/i;
const LOGIN_SERVICE_URL = 'http://127.0.0.1:3129';

type ToolCall = CallToolRequest['params'];

/** Runs a browser tool. If it types a login, returns only once the real value is in the page. */
export async function callAndFill(
	call: ToolCall,
	run: (call: ToolCall) => Promise<CallToolResult>,
	waitForFill = askLoginService,
): Promise<CallToolResult> {
	const typed = typedTexts(call).filter((text) =>
		text.toUpperCase().includes(PLACEHOLDER_PREFIX),
	);
	if (typed.length === 0) return run(call);
	if (!typed.every((text) => PLACEHOLDER.test(text))) {
		return failure(
			'Type each login placeholder on its own, exactly as get_login returns it.',
		);
	}
	if (call.arguments?.submitKey) {
		return failure(
			'Type the login without submitKey, then press the key in a second call.',
		);
	}

	const since = Date.now();
	const result = await run(call);
	if (result.isError) return result;
	const error = await waitForFill(typed, since);
	if (error) {
		return failure(
			`The login was not filled in: ${error}. The field may still hold the placeholder, so don't submit the form.`,
		);
	}
	return {
		...result,
		content: [
			...result.content,
			{ type: 'text', text: 'The real login is in the page now.' },
		],
	};
}

function typedTexts({ arguments: args = {} }: ToolCall): string[] {
	const elements = Array.isArray(args.elements) ? args.elements : [];
	return [args.value, args.text, ...elements.map(({ value }) => value)]
		.filter((text) => typeof text === 'string')
		.map((text) => text.trim());
}

async function askLoginService(
	placeholders: string[],
	since: number,
): Promise<string | undefined> {
	try {
		const response = await fetch(`${LOGIN_SERVICE_URL}/wait`, {
			method: 'POST',
			body: JSON.stringify({ placeholders, since }),
		});
		return ((await response.json()) as { error?: string }).error;
	} catch {
		return "The login service doesn't answer";
	}
}

function failure(text: string): CallToolResult {
	return { content: [{ type: 'text', text }], isError: true };
}
