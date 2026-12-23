import { type Message, MessageReferenceType } from 'discord.js';
import { addRepliedTo } from '../claude/notices.ts';
import { isPrivateAnswer } from '../stream/discord.ts';
import logger from '../utils/logger.ts';

export async function addReplyContext(
	message: Message,
	prompt: string,
): Promise<string> {
	const { reference } = message;
	if (
		!reference?.messageId ||
		reference.type !== MessageReferenceType.Default ||
		reference.channelId !== message.channelId
	) {
		return prompt;
	}

	let repliedTo: Message;
	try {
		repliedTo = await message.channel.messages.fetch(reference.messageId);
	} catch (error) {
		logger.warn({ error }, 'Could not fetch the replied-to message');
		return prompt;
	}

	// Wicek forgets which reader wrote an answer when it restarts, so a late
	// reply to a private answer ends up here
	const text = isPrivateAnswer(repliedTo)
		? "(a reader's private answer, which you can't see)"
		: repliedTo.content;
	return text
		? addRepliedTo(describeAuthor(message, repliedTo), text, prompt)
		: prompt;
}

function describeAuthor(message: Message, repliedTo: Message): string {
	if (repliedTo.author.id === message.client.user.id) return 'you';
	if (repliedTo.author.id === message.author.id) return 'the user';
	return 'someone else';
}
