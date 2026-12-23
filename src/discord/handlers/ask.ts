import {
	ChannelType,
	type ChatInputCommandInteraction,
	type Client,
	type Message,
	type SendableChannels,
} from 'discord.js';
import { beginConversation, endConversation } from '../../claude/activity.ts';
import { type AgentEvent, streamAgent } from '../../claude/agent.ts';
import { AgentInbox } from '../../claude/inbox.ts';
import {
	saveInterruptedRun,
	takeInterruptedRun,
} from '../../claude/interrupted.ts';
import { addNotices } from '../../claude/notices.ts';
import {
	directMessageKey,
	getSession,
	setSession,
} from '../../claude/sessions.ts';
import { streamToDiscord } from '../../stream/discord.ts';
import logger from '../../utils/logger.ts';
import {
	buildPromptWithAttachments,
	downloadAttachments,
} from '../attachments.ts';
import { addReplyContext } from '../replies.ts';

const TYPING_INTERVAL_MS = 8_000;
const MAX_AUTO_RESUMES = 2;

interface ActiveRun {
	channel: SendableChannels;
	userId: string;
	inbox: AgentInbox;
	controller: AbortController;
	resumeCount: number;
}

const inboxes = new Map<string, AgentInbox>();
let activeRun: ActiveRun | null = null;
let runQueue: Promise<void> = Promise.resolve();
let queuedRunCount = 0;

export function stopAgent(): boolean {
	if (!activeRun) return false;
	activeRun.controller.abort();
	return true;
}

export async function interruptActiveRun() {
	const run = activeRun;
	if (!run) return;

	saveInterruptedRun({
		channelId: run.channel.id,
		userId: run.userId,
		pendingMessages: run.inbox.takePending(),
		resumeCount: run.resumeCount,
	});
	run.controller.abort();
	await run.channel
		.send("Restarting – I'll pick this up when I'm back.")
		.catch(() => {});
}

export async function resumeInterruptedRun(client: Client) {
	const run = takeInterruptedRun();
	if (!run) return;

	const channel = await client.channels.fetch(run.channelId).catch(() => null);
	if (!channel || !('send' in channel)) {
		logger.warn({ channelId: run.channelId }, 'Interrupted run channel gone');
		return;
	}

	if (run.resumeCount >= MAX_AUTO_RESUMES) {
		await channel
			.send(
				"I restarted mid-task again, so I'm not resuming on my own. Send a message to continue.",
			)
			.catch(() => {});
		return;
	}

	logger.info({ channelId: run.channelId }, 'Resuming interrupted run');
	await runAgent(
		buildResumePrompt(run.pendingMessages),
		channel as SendableChannels,
		run.userId,
		run.resumeCount + 1,
	);
}

export function contextKey(
	channel: { type: ChannelType; id: string },
	userId: string,
): string {
	if (channel.type === ChannelType.DM) return directMessageKey(userId);
	if (channel.type === ChannelType.PublicThread) return `thread:${channel.id}`;
	return `channel:${channel.id}`;
}

async function runAgent(
	message: string,
	channel: SendableChannels,
	userId: string,
	resumeCount = 0,
) {
	const key = contextKey(channel, userId);
	const prompt = addNotices(key, message);
	if (inboxes.get(key)?.push(prompt)) {
		logger.info({ key }, 'Steered running agent');
		return;
	}

	const inbox = new AgentInbox();
	inboxes.set(key, inbox);

	const previousRun = runQueue;
	let releaseQueue = () => {};
	runQueue = new Promise((resolve) => {
		releaseQueue = resolve;
	});

	if (queuedRunCount++ > 0) {
		await channel
			.send("Queued – I'll start once the current task is done.")
			.catch(() => {});
	}

	await Promise.all([previousRun, beginConversation(key)]);

	const typingInterval = channel.isTextBased()
		? setInterval(() => {
				channel.sendTyping().catch(() => {});
			}, TYPING_INTERVAL_MS)
		: undefined;
	const controller = new AbortController();
	activeRun = { channel, userId, inbox, controller, resumeCount };

	try {
		if (channel.isTextBased()) await channel.sendTyping();

		const events = saveSessionEarly(
			streamAgent({
				prompt,
				sessionId: getSession(key),
				conversation: key,
				abortController: controller,
				inbox,
			}),
			key,
		);

		const { sessionId } = await streamToDiscord(
			events,
			channel,
			controller.signal,
		);

		if (sessionId) {
			setSession(key, sessionId);
		}
	} catch (error) {
		if (!controller.signal.aborted) {
			logger.error({ error }, 'Agent run failed');
			await channel.send('Something went wrong.').catch(() => {});
		}
	} finally {
		if (typingInterval) clearInterval(typingInterval);
		inbox.close();
		if (inboxes.get(key) === inbox) {
			inboxes.delete(key);
			endConversation(key);
		}
		activeRun = null;
		queuedRunCount--;
		releaseQueue();
	}

	const undelivered = inbox.takePending();
	if (undelivered.length > 0 && !controller.signal.aborted) {
		await runAgent(undelivered.join('\n\n'), channel, userId);
	}
}

export async function handleAskInteraction(
	interaction: ChatInputCommandInteraction,
) {
	const prompt = interaction.options.getString('prompt', true);
	await interaction.deferReply();

	const channel = interaction.channel;
	if (!channel) {
		await interaction.editReply('Could not resolve channel.');
		return;
	}

	if (channel.type === ChannelType.GuildText) {
		const thread = await channel.threads.create({
			name: prompt.slice(0, 100),
			autoArchiveDuration: 60,
		});

		await interaction.editReply(`Continuing in ${thread}`);
		await runAgent(prompt, thread, interaction.user.id);
		return;
	}

	await interaction.deleteReply();
	await runAgent(prompt, channel as SendableChannels, interaction.user.id);
}

export async function handleAskMessage(message: Message, prompt: string) {
	if (!('send' in message.channel)) return;

	let fullPrompt = await addReplyContext(message, prompt);
	if (message.attachments.size > 0) {
		const paths = await downloadAttachments(message.attachments);
		fullPrompt = buildPromptWithAttachments(fullPrompt, paths);
	}

	if (message.channel.type === ChannelType.GuildText) {
		const thread = await message.channel.threads.create({
			name: prompt.slice(0, 100),
			autoArchiveDuration: 60,
			startMessage: message,
		});
		await runAgent(fullPrompt, thread, message.author.id);
		return;
	}

	await runAgent(
		fullPrompt,
		message.channel as SendableChannels,
		message.author.id,
	);
}

function buildResumePrompt(pendingMessages: string[]): string {
	const notice =
		'Wicek restarted while you were working on this conversation, most likely because of a deploy, and your last turn was cut off. Pick up where you left off. Check what already happened (pushes, deploys, clicks, sent messages) before repeating any action.';
	if (pendingMessages.length === 0) return notice;

	return `${notice}\n\nThe user also sent this while you were working:\n\n${pendingMessages.join('\n\n')}`;
}

async function* saveSessionEarly(
	events: AsyncIterable<AgentEvent>,
	key: string,
): AsyncGenerator<AgentEvent> {
	for await (const event of events) {
		if (event.type === 'session') setSession(key, event.sessionId);
		yield event;
	}
}
