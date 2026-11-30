import { initConsolidation } from './claude/consolidation.ts';
import { flushSessions } from './claude/sessions.ts';
import { initCommuteChecks, stopCommuteChecks } from './commute/scheduler.ts';
import { initCronScheduler, stopCronScheduler } from './cron/scheduler.ts';
import { createClient } from './discord/client.ts';
import { registerCommands } from './discord/commands.ts';
import { attachInteractionHandler } from './discord/handlers/interaction.ts';
import { attachMessageHandler } from './discord/handlers/message.ts';
import { getEnv } from './utils/env.ts';
import logger from './utils/logger.ts';
import { startWebhookServer } from './webhooks/server.ts';

const token = getEnv('DISCORD_TOKEN');
const clientId = getEnv('CLIENT_ID');

await registerCommands(token, clientId);

const client = createClient();
const webhookServer = startWebhookServer(client);

client.once('ready', (c) => {
	logger.info({ user: c.user.tag }, 'Bot ready');
	initCronScheduler(client);
	initCommuteChecks(client);
	initConsolidation(client);
});

attachInteractionHandler(client);
attachMessageHandler(client);

await client.login(token);

function shutdown(signal: string) {
	logger.info({ signal }, 'Shutting down');
	stopCronScheduler();
	stopCommuteChecks();
	webhookServer.close();
	flushSessions();
	client.destroy();
	process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
