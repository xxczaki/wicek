import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	ChannelType,
	type EmbedBuilder,
	type Message,
	type MessageCreateOptions,
} from 'discord.js';
import { sendReaderAnswer } from '../../stream/discord.ts';
import { handleReaderReply } from './reader-reply.ts';

process.env.READERS = JSON.stringify([
	{ name: 'health', description: 'Apple Health', url: 'http://health.test' },
]);

const CHANNEL_ID = 'thread-1';

function createChannel() {
	const sent: MessageCreateOptions[] = [];
	let nextId = 0;
	const channel = {
		id: CHANNEL_ID,
		type: ChannelType.PublicThread,
		isSendable: () => true,
		sendTyping: async () => {},
		send: async (payload: MessageCreateOptions | string) => {
			sent.push(typeof payload === 'string' ? { content: payload } : payload);
			return { id: `sent-${nextId++}` } as Message;
		},
	};
	return { channel, sent };
}

function createReply({
	channel,
	repliedToId,
	content,
}: {
	channel: ReturnType<typeof createChannel>['channel'];
	repliedToId: string | undefined;
	content: string;
}) {
	return {
		channel,
		channelId: CHANNEL_ID,
		content,
		author: { id: 'user-1' },
		client: { user: { id: 'bot-1' } },
		reference: repliedToId
			? { messageId: repliedToId, channelId: CHANNEL_ID }
			: null,
	} as unknown as Message;
}

test('a reply to a private answer goes straight to its reader', async (context) => {
	const { channel, sent } = createChannel();
	await sendReaderAnswer(channel, { reader: 'health', answer: 'You slept 6h' });

	const requests: { url: string; body: unknown }[] = [];
	context.mock.method(
		globalThis,
		'fetch',
		async (url: URL, init: RequestInit) => {
			requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
			return Response.json({ answer: 'Nov 28 was cut short' });
		},
	);

	const handled = await handleReaderReply(
		createReply({
			channel,
			repliedToId: 'sent-0',
			content: '<@bot-1> why was Nov 28 short?',
		}),
	);

	assert.equal(handled, true);
	assert.deepEqual(requests, [
		{
			url: 'http://health.test/ask',
			body: {
				question: 'why was Nov 28 short?',
				conversation: `thread:${CHANNEL_ID}`,
			},
		},
	]);
	const embed = sent.at(-1)?.embeds?.[0] as EmbedBuilder;
	assert.equal(embed.data.description, 'Nov 28 was cut short');
});

test('other messages are left to Wicek', async () => {
	const { channel } = createChannel();

	assert.equal(
		await handleReaderReply(
			createReply({ channel, repliedToId: undefined, content: 'hi' }),
		),
		false,
	);
	assert.equal(
		await handleReaderReply(
			createReply({ channel, repliedToId: 'unknown', content: 'hi' }),
		),
		false,
	);
});

test('a failing reader is reported in the channel', async (context) => {
	const { channel, sent } = createChannel();
	await sendReaderAnswer(channel, { reader: 'health', answer: 'You slept 6h' });
	context.mock.method(globalThis, 'fetch', async () => {
		throw new Error('connect ECONNREFUSED');
	});

	await handleReaderReply(
		createReply({ channel, repliedToId: 'sent-0', content: 'and last week?' }),
	);

	assert.equal(
		sent.at(-1)?.content,
		'The health reader is unreachable: connect ECONNREFUSED',
	);
});
