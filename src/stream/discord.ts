import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
	AttachmentBuilder,
	type Client,
	EmbedBuilder,
	type Message,
	type MessageCreateOptions,
	MessageFlags,
	type SendableChannels,
} from 'discord.js';
import type { AgentEvent } from '../claude/events.ts';
import { recordNotice } from '../claude/notices.ts';
import { type ReaderAnswer, rememberAnswerMessage } from '../claude/readers.ts';
import { redactSecrets } from '../claude/secrets.ts';
import { directMessageKey } from '../claude/sessions.ts';
import logger from '../utils/logger.ts';

interface ToolLine {
	label: string;
	count: number;
	mixed: boolean;
	line: string;
}

const SAFE_LIMIT = 1900;
const MAX_FILES_PER_MESSAGE = 10;
const FLUSH_INTERVAL_MS = 1500;
const TOOL_INPUT_LIMIT = 200;
const READER_EMBED_LIMIT = 4000;
const READER_EMBED_COLOR = 0xf0b232;
const PRIVATE_FOOTER =
	"🔒 Private – Wicek can't see this · Reply to ask a follow-up";
const SENDABLE_EXTENSIONS = [
	'png',
	'jpg',
	'jpeg',
	'gif',
	'webp',
	'svg',
	'pdf',
	'csv',
	'json',
	'txt',
	'md',
	'html',
];
const FILE_PATH_REGEX = new RegExp(
	`/[\\w./-]+\\.(?:${SENDABLE_EXTENSIONS.join('|')})`,
	'gi',
);

export interface MessageTarget {
	send: (options: MessageCreateOptions) => Promise<Message>;
}

export async function streamToDiscord(
	events: AsyncIterable<AgentEvent>,
	channel: SendableChannels,
	signal?: AbortSignal,
): Promise<{ sessionId: string }> {
	let currentMessage: Message | null = null;
	let buffer = '';
	let lastFlush = 0;
	let sessionId = '';
	let isThinking = false;
	let gotResult = false;
	let gotError = false;
	let gotReaderAnswer = false;
	const recentTools: string[] = [];
	let lastTool = null as ToolLine | null;
	const posts = new Map<Message, string>();

	async function post(content: string) {
		const message = await sendText(channel, content);
		posts.set(message, content);
		return message;
	}

	async function update(message: Message, content: string) {
		await editText(message, content);
		posts.set(message, content);
	}

	async function flush() {
		if (!buffer) return;

		while (buffer.length > SAFE_LIMIT) {
			const splitAt = findSplitPoint(buffer, SAFE_LIMIT);
			const chunk = buffer.slice(0, splitAt);
			buffer = buffer.slice(splitAt).replace(/^\n+/, '');
			if (isThinking && !buffer.startsWith('>')) buffer = `> ${buffer}`;

			if (currentMessage) {
				await update(currentMessage, chunk);
			} else {
				await post(chunk);
			}
			currentMessage = null;
		}

		if (!buffer) return;
		if (!currentMessage) {
			currentMessage = await post(buffer);
		} else {
			await update(currentMessage, buffer);
		}
		lastFlush = Date.now();
	}

	async function finalizeCurrent() {
		if (buffer) await flush();
		currentMessage = null;
		buffer = '';
		lastTool = null;
	}

	try {
		for await (const event of events) {
			switch (event.type) {
				case 'thinking':
				case 'session':
				case 'context':
					break;

				case 'text': {
					lastTool = null;
					if (isThinking) {
						buffer = ensureLineStart(buffer);
						buffer += '\n';
						isThinking = false;
					}
					buffer += event.content;

					if (
						buffer.length > SAFE_LIMIT ||
						Date.now() - lastFlush >= FLUSH_INTERVAL_MS
					)
						await flush();
					break;
				}

				case 'tool_start': {
					buffer = ensureLineStart(buffer);

					// Keep a verbose record for error diagnostics, but render only
					// a compact tool/skill name on the happy path.
					recentTools.push(
						event.input
							? `\`${event.name}\` ${truncate(event.input, TOOL_INPUT_LIMIT)}`
							: `\`${event.name}\``,
					);

					const label = compactToolLabel(event.name, event.input);
					if (recentTools.length > 5) recentTools.shift();
					if (lastTool && buffer.endsWith(lastTool.line)) {
						buffer = buffer.slice(0, -lastTool.line.length);
						lastTool.mixed ||= lastTool.label !== label;
						lastTool.count++;
					} else {
						lastTool = { label, count: 1, mixed: false, line: '' };
					}
					lastTool.line = lastTool.mixed
						? `-# ${lastTool.count} tool calls · ${label}\n`
						: formatToolLine(label, lastTool.count);
					buffer += lastTool.line;

					if (
						!currentMessage ||
						buffer.length > SAFE_LIMIT ||
						Date.now() - lastFlush >= FLUSH_INTERVAL_MS
					)
						await flush();
					break;
				}

				case 'user_message': {
					await finalizeCurrent();
					break;
				}

				case 'reader_answer': {
					await finalizeCurrent();
					await sendReaderAnswer(channel, event);
					gotReaderAnswer = true;
					break;
				}

				case 'result': {
					sessionId = event.sessionId;
					gotResult = true;
					break;
				}

				case 'error': {
					gotError = true;
					logger.error({ message: event.message }, 'Agent error');
					await finalizeCurrent();
					let detail = `**Error:** ${event.message}`;
					if (recentTools.length > 0) {
						const trail = recentTools.map((t) => `-# ${t}`).join('\n');
						detail += `\n\n**What it was doing:**\n${trail}`;
					}
					await sendText(channel, truncate(detail, SAFE_LIMIT));
					return { sessionId };
				}
			}
		}

		if (!gotResult && !gotError) {
			await finalizeCurrent();
			if (!signal?.aborted) {
				logger.error('Claude process ended without a result event');
				await sendText(
					channel,
					'**Error:** The AI process terminated unexpectedly. Please try again.',
				);
			}
			return { sessionId };
		}

		if (buffer) {
			await flush();
		} else if (!currentMessage && !gotReaderAnswer) {
			await sendText(channel, '*(No response)*');
		}

		await attachMentionedFiles(posts);
	} catch (error) {
		logger.error({ error }, 'Stream-to-Discord failed');
		await sendText(
			channel,
			'Something went wrong while streaming the response.',
		).catch(() => {});
	}

	return { sessionId };
}

export async function sendDirectMessage(
	client: Client,
	userId: string,
	text: string,
) {
	const user = await client.users.fetch(userId);
	const posts = new Map<Message, string>();
	for (const chunk of splitText(text, SAFE_LIMIT)) {
		posts.set(await sendText(user, chunk), chunk);
	}
	recordNotice(directMessageKey(userId), redactSecrets(text));
	await attachMentionedFiles(posts);
}

function sendText(channel: MessageTarget, content: string) {
	return channel.send({
		content: formatForDiscord(redactSecrets(content)),
		flags: MessageFlags.SuppressEmbeds,
	});
}

function editText(message: Message, content: string) {
	return message.edit({
		content: formatForDiscord(redactSecrets(content)),
		flags: MessageFlags.SuppressEmbeds,
	});
}

// An embed keeps private text visibly apart from Wicek's, and is sent apart
// from the agent's posts so file paths in it never become attachments.
// Discord builds no link previews from embed text. Every chunk carries the
// footer so a reply to any of them goes back to the reader.
export async function sendReaderAnswer(
	target: MessageTarget,
	{ reader, answer }: Pick<ReaderAnswer, 'reader' | 'answer'>,
) {
	const chunks = splitText(
		redactSecrets(answer).trim() || '(empty answer)',
		READER_EMBED_LIMIT,
	);
	for (const chunk of chunks) {
		const embed = new EmbedBuilder()
			.setColor(READER_EMBED_COLOR)
			.setDescription(chunk)
			.setFooter({ text: PRIVATE_FOOTER });
		const message = await target.send({ embeds: [embed] });
		rememberAnswerMessage(message.id, reader);
	}
}

export function isPrivateAnswer(message: Message): boolean {
	return (
		message.author.id === message.client.user.id &&
		message.embeds.some((embed) => embed.footer?.text === PRIVATE_FOOTER)
	);
}

function splitText(text: string, limit: number): string[] {
	const chunks: string[] = [];
	let remaining = text.trim();
	while (remaining.length > limit) {
		const splitAt = findSplitPoint(remaining, limit);
		chunks.push(remaining.slice(0, splitAt));
		remaining = remaining.slice(splitAt).replace(/^\n+/, '');
	}
	chunks.push(remaining);
	return chunks;
}

function findSplitPoint(text: string, limit: number): number {
	const minimum = limit / 2;
	const fenceRanges = findFenceRanges(text);
	const isOutsideFence = (index: number) =>
		!fenceRanges.some(([start, end]) => index > start && index < end);

	const paragraphBreak = findLastBreak(text, '\n\n', limit, isOutsideFence);
	if (paragraphBreak > minimum) return paragraphBreak;

	const lineBreak = findLastBreak(text, '\n', limit, isOutsideFence);
	if (lineBreak > minimum) return lineBreak;

	const anyLineBreak = text.lastIndexOf('\n', limit);
	return anyLineBreak > minimum ? anyLineBreak : limit;
}

function findLastBreak(
	text: string,
	separator: string,
	limit: number,
	isAllowed: (index: number) => boolean,
): number {
	let index = text.lastIndexOf(separator, limit - separator.length);
	while (index > 0 && !isAllowed(index)) {
		index = text.lastIndexOf(separator, index - 1);
	}
	return index;
}

function findFenceRanges(text: string): [number, number][] {
	const ranges: [number, number][] = [];
	let openAt: number | null = null;
	for (const match of text.matchAll(/^```/gm)) {
		if (openAt === null) {
			openAt = match.index;
		} else {
			ranges.push([openAt, match.index]);
			openAt = null;
		}
	}
	if (openAt !== null) ranges.push([openAt, text.length]);
	return ranges;
}

// Discord shows a lone `>` literally instead of as an empty quote line, so
// blank lines inside a quote become plain blank lines between quote blocks.
function formatForDiscord(text: string): string {
	let isInFence = false;
	return text
		.split('\n')
		.map((line) => {
			if (line.startsWith('```')) isInFence = !isInFence;
			if (!isInFence && /^>[ \t]*$/.test(line)) return '';
			return line;
		})
		.join('\n');
}

function ensureLineStart(buf: string): string {
	if (!buf || buf.endsWith('\n')) return buf;
	return `${buf}\n`;
}

function truncate(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit - 1)}…`;
}

const TOOL_VERBS: Record<string, string> = {
	Bash: 'Ran a command',
	Read: 'Read a file',
	Write: 'Wrote a file',
	Edit: 'Edited a file',
	Glob: 'Searched for files',
	Grep: 'Searched the code',
	WebFetch: 'Fetched a page',
	WebSearch: 'Searched the web',
};

function compactToolLabel(name: string, input: string): string {
	if (name === 'Skill') return input ? `Used skill: ${input}` : 'Used a skill';
	if (name === 'Agent')
		return input ? `Spawned sub-agent: ${input}` : 'Spawned a sub-agent';
	if (name.startsWith('mcp__'))
		return `Used ${name.slice(5).split('__').join(' · ')}`;
	return TOOL_VERBS[name] ?? `Used ${name}`;
}

function formatToolLine(label: string, count: number): string {
	return count > 1 ? `-# ${label} ×${count}\n` : `-# ${label}\n`;
}

function isSendableArtifact(path: string): boolean {
	return (
		!path.includes('/attachments/') &&
		existsSync(path) &&
		!isInsideGitRepo(path)
	);
}

function isInsideGitRepo(path: string): boolean {
	let dir = dirname(path);
	while (true) {
		if (existsSync(join(dir, '.git'))) return true;
		const parent = dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

async function attachMentionedFiles(posts: Map<Message, string>) {
	const attached = new Set<string>();

	for (const [message, content] of posts) {
		const paths = extractFilePaths(content)
			.filter((path) => !attached.has(path))
			.slice(0, MAX_FILES_PER_MESSAGE);
		if (paths.length === 0) continue;

		for (const path of paths) attached.add(path);
		try {
			await message.edit({
				files: paths.map((path) => new AttachmentBuilder(path)),
			});
		} catch (error) {
			logger.error({ error, paths }, 'Failed to attach files');
		}
	}
}

function extractFilePaths(text: string): string[] {
	const matches = text.match(FILE_PATH_REGEX) || [];
	return [...new Set(matches)].filter(isSendableArtifact);
}
