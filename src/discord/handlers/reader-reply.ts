import type { Message, SendableChannels } from 'discord.js';
import { queryReader, readerForAnswerMessage } from '../../claude/readers.ts';
import { sendReaderAnswer } from '../../stream/discord.ts';
import logger from '../../utils/logger.ts';
import { extractPromptFromMention } from '../guards.ts';
import { contextKey } from './ask.ts';

const TYPING_INTERVAL_MS = 8_000;

// A reply to a private answer goes straight to its reader, so Wicek never
// sees the follow-up question either
export async function handleReaderReply(message: Message): Promise<boolean> {
	const reference = message.reference;
	if (!reference?.messageId || reference.channelId !== message.channelId) {
		return false;
	}
	const reader = readerForAnswerMessage(reference.messageId);
	if (!reader || !message.channel.isSendable()) return false;

	const question = extractPromptFromMention(message);
	if (!question) return true;

	const channel: SendableChannels = message.channel;
	const typingInterval = setInterval(() => {
		channel.sendTyping().catch(() => {});
	}, TYPING_INTERVAL_MS);

	try {
		await channel.sendTyping();
		const answer = await queryReader({
			reader,
			question,
			conversation: contextKey(channel, message.author.id),
		});
		if (answer === undefined) throw new Error('failed with 404');
		await sendReaderAnswer(channel, { reader: reader.name, answer });
	} catch (error) {
		logger.error({ err: error, reader: reader.name }, 'Reader reply failed');
		const detail = error instanceof Error ? error.message : String(error);
		await channel
			.send(`The ${reader.name} reader is unreachable: ${detail}`)
			.catch(() => {});
	} finally {
		clearInterval(typingInterval);
	}
	return true;
}
