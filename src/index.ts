import { initConsolidation } from './claude/consolidation.ts';
import { flushSessions } from './claude/sessions.ts';
import { initCommuteChecks, stopCommuteChecks } from './commute/scheduler.ts';
import {
	initCronScheduler,
	resumeJobs,
	stopCronScheduler,
	suspendJobs,
} from './cron/scheduler.ts';
import { createClient } from './discord/client.ts';
import { registerCommands } from './discord/commands.ts';
import {
	interruptActiveRun,
	resumeInterruptedRun,
} from './discord/handlers/ask.ts';
import { attachInteractionHandler } from './discord/handlers/interaction.ts';
import { attachMessageHandler } from './discord/handlers/message.ts';
import { getEnv } from './utils/env.ts';
import logger from './utils/logger.ts';
import { startWebhookServer } from './webhooks/server.ts';

const SHUTDOWN_NOTICE_TIMEOUT_MS = 3_000;

const token = getEnv('DISCORD_TOKEN');
const clientId = getEnv('CLIENT_ID');

await registerCommands(token, clientId);

const client = createClient();
const webhookServer = startWebhookServer(client);

client.once('ready', (c) => {
	logger.info({ user: c.user.tag }, 'Bot ready');
	resumeJobs(client).catch((error) =>
		logger.error({ error }, 'Failed to resume interrupted jobs'),
	);
	initCronScheduler(client);
	initCommuteChecks(client);
	initConsolidation(client);
	resumeInterruptedRun(client).catch((error) =>
		logger.error({ error }, 'Failed to resume interrupted run'),
	);
});

attachInteractionHandler(client);
attachMessageHandler(client);

await client.login(token);

let isShuttingDown = false;

async function shutdown(signal: string) {
	if (isShuttingDown) return;
	isShuttingDown = true;

	logger.info({ signal }, 'Shutting down');
	stopCronScheduler();
	stopCommuteChecks();
	webhookServer.close();
	suspendJobs();
	await Promise.race([
		interruptActiveRun(),
		new Promise((resolve) => setTimeout(resolve, SHUTDOWN_NOTICE_TIMEOUT_MS)),
	]);
	flushSessions();
	client.destroy();
	process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
