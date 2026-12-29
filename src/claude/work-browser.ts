import type {
	HookCallbackMatcher,
	HookEvent,
	HookInput,
	HookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import { wakeBrowser } from '../browser/wake.ts';
import logger from '../utils/logger.ts';

export const WORK_BROWSER_TOOL_PREFIX = 'mcp__chrome-devtools__';

const WORK_BROWSER_DEBUG_URL = 'http://127.0.0.1:9222';

export const WORK_BROWSER_MCP = {
	'chrome-devtools': {
		type: 'stdio' as const,
		command: './node_modules/.bin/chrome-devtools-mcp',
		args: ['--browser-url=http://localhost:9222'],
	},
};

export const WORK_BROWSER_HOOKS: Partial<
	Record<HookEvent, HookCallbackMatcher[]>
> = {
	PreToolUse: [{ hooks: [wakeWorkBrowser] }],
};

async function wakeWorkBrowser(input: HookInput): Promise<HookJSONOutput> {
	const activityFile = process.env.WORK_BROWSER_ACTIVITY_FILE;
	if (
		!activityFile ||
		input.hook_event_name !== 'PreToolUse' ||
		!input.tool_name.startsWith(WORK_BROWSER_TOOL_PREFIX)
	)
		return {};
	try {
		await wakeBrowser(
			activityFile,
			process.env.WORK_BROWSER_DEBUG_URL ?? WORK_BROWSER_DEBUG_URL,
		);
	} catch (error) {
		logger.warn({ err: error }, 'Work browser did not wake up');
	}
	return {};
}
