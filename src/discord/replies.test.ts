import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EmbedBuilder, Message, MessageCreateOptions } from 'discord.js';
import { sendReaderAnswer } from '../stream/discord.ts';
import { addReplyContext } from './replies.ts';

const client = { user: { id: 'bot-1' } };

interface RepliedTo {
	content: string;
	author?: { id: string };
	embeds?: unknown[];
}

function replyTo(repliedTo: RepliedTo | undefined, type = 0) {
	return {
		client,
		author: { id: 'user-1' },
		channelId: 'channel-1',
		reference: { messageId: 'message-1', channelId: 'channel-1', type },
		channel: {
			messages: {
				fetch: async () => {
					if (!repliedTo) throw new Error('Unknown Message');
					return { client, embeds: [], ...repliedTo };
				},
			},
		},
	} as unknown as Message;
}

test('quotes the message the user replied to', async () => {
	const prompt = await addReplyContext(
		replyTo({
			author: { id: 'bot-1' },
			content: 'Want me to open the PR?',
		}),
		'yes open pr',
	);
	assert.match(prompt, /earlier message from you/);
	assert.match(prompt, /Want me to open the PR\?/);
	assert.ok(prompt.endsWith('yes open pr'));
});

test('never quotes a private reader answer', async () => {
	const sent: MessageCreateOptions[] = [];
	await sendReaderAnswer(
		{
			send: async (payload) => {
				sent.push(payload);
				return { id: 'answer-1' } as Message;
			},
		},
		{ reader: 'bank', answer: 'Balance: 1234' },
	);
	const [embed] = sent[0].embeds as EmbedBuilder[];

	const prompt = await addReplyContext(
		replyTo({
			author: { id: 'bot-1' },
			content: '',
			embeds: [embed.data],
		}),
		'and last month?',
	);
	assert.match(prompt, /private answer/);
	assert.doesNotMatch(prompt, /1234/);
});

test('falls back to the bare message for forwards and deleted messages', async () => {
	assert.equal(await addReplyContext(replyTo(undefined), 'hi'), 'hi');
	assert.equal(
		await addReplyContext(replyTo({ content: 'forwarded' }, 1), 'hi'),
		'hi',
	);
});
