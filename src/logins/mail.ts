import type { ServerResponse } from 'node:http';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { convert } from 'html-to-text';
import {
	type FetchMessageObject,
	ImapFlow,
	type MessageAddressObject,
	type MessageStructureObject,
	type SearchObject,
} from 'imapflow';
import { type LoginsConfig, readSecret } from './config.ts';
import { HttpError } from './http-error.ts';
import { siteOf } from './websites.ts';

const IMAP_TIMEOUT_MS = 20_000; // 20 seconds
const LOGIN_EMAIL_MAX_AGE_MS = 10 * 60_000; // 10 minutes
const LOGIN_EMAIL_SEARCH_LIMIT = 10;
const DEFAULT_SEARCH_LIMIT = 20;
const DEFAULT_FOLDER = 'INBOX';
const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
const MAX_TEXT_CHARACTERS = 50_000; // Claude Code refuses tool results of more than 25,000 tokens

export type Inbox = Pick<
	ImapFlow,
	| 'list'
	| 'mailboxOpen'
	| 'search'
	| 'fetchAll'
	| 'fetchOne'
	| 'download'
	| 'logout'
	| 'close'
>;

type Params = Partial<Record<string, string>>;

/** The user's mailbox. Folders are opened read-only, so nothing changes or gets marked as read. */
export class Mail {
	#openInbox: () => Promise<Inbox>;

	constructor(openInbox: () => Promise<Inbox>) {
		this.#openInbox = openInbox;
	}

	folders() {
		return this.#read(async (inbox) => ({
			folders: (await inbox.list())
				.filter(({ flags }) => !flags.has('\\Noselect'))
				.map(({ path, specialUse }) => ({ name: path, role: specialUse })),
		}));
	}

	search({ folder, limit, unseen, ...filters }: Params) {
		return this.#read(async (inbox) => {
			const criteria: SearchObject = { all: true, ...filters };
			if (unseen === 'true') criteria.seen = false;
			await inbox.mailboxOpen(folder ?? DEFAULT_FOLDER, { readOnly: true });
			return findNewest(inbox, criteria, Number(limit ?? DEFAULT_SEARCH_LIMIT));
		});
	}

	message({ folder, uid = '' }: Params) {
		return this.#read(async (inbox) => {
			await inbox.mailboxOpen(folder ?? DEFAULT_FOLDER, { readOnly: true });
			return readEmail(inbox, uid);
		});
	}

	/** Streamed, since a big attachment doesn't fit in the container's memory. */
	sendAttachment(
		{ folder, uid = '', part = '' }: Params,
		response: ServerResponse,
	) {
		return this.#read(async (inbox) => {
			await inbox.mailboxOpen(folder ?? DEFAULT_FOLDER, { readOnly: true });
			const { meta, content } = await inbox.download(uid, part, {
				uid: true,
				chunkSize: ATTACHMENT_CHUNK_BYTES,
			});
			if (!content) throw new HttpError(404, 'No such attachment');
			response.writeHead(200, {
				'content-type': meta.contentType ?? 'application/octet-stream',
				'x-filename': encodeURIComponent(meta.filename ?? ''),
			});
			await pipeline(content, response);
		});
	}

	/** The newest email one of the sites sent in the last 10 minutes. */
	newestFrom(sites: string[]) {
		return this.#read(async (inbox) => {
			const oldest = new Date(Date.now() - LOGIN_EMAIL_MAX_AGE_MS);
			await inbox.mailboxOpen(DEFAULT_FOLDER, { readOnly: true });
			const { messages } = await findNewest(
				inbox,
				{ since: oldest },
				LOGIN_EMAIL_SEARCH_LIMIT,
			);
			const match = messages.find(
				({ date, senderDomain }) =>
					date && date >= oldest && sites.includes(siteOf(senderDomain)),
			);
			if (!match) {
				throw new HttpError(404, 'No email from this website in 10 minutes');
			}
			return readEmail(inbox, String(match.uid));
		});
	}

	async #read<Result>(
		read: (inbox: Inbox) => Promise<Result>,
	): Promise<Result> {
		let inbox: Inbox | undefined;
		try {
			inbox = await this.#openInbox();
			return await read(inbox);
		} catch (error) {
			if (error instanceof HttpError) throw error;
			throw new HttpError(502, `Reading mail failed: ${describe(error)}`);
		} finally {
			await inbox?.logout().catch(() => inbox?.close());
		}
	}
}

export async function openInbox(config: LoginsConfig): Promise<Inbox> {
	const client = new ImapFlow({
		host: config.mailServer,
		port: 993,
		secure: true,
		auth: {
			user: readSecret(config.mailUsernameFile),
			pass: readSecret(config.mailPasswordFile),
		},
		logger: false,
		disableAutoIdle: true,
		connectionTimeout: IMAP_TIMEOUT_MS,
		greetingTimeout: IMAP_TIMEOUT_MS,
		socketTimeout: IMAP_TIMEOUT_MS,
	});
	// Commands reject on their own. Without a listener, this event would end the process.
	client.on('error', () => {});
	await client.connect();
	return client;
}

async function findNewest(inbox: Inbox, criteria: SearchObject, limit: number) {
	const uids = (await inbox.search(criteria, { uid: true })) || [];
	const newest = uids.sort((left, right) => right - left).slice(0, limit);
	if (newest.length === 0) return { total: 0, messages: [] };

	const messages = await inbox.fetchAll(
		newest.join(','),
		{ uid: true, flags: true, envelope: true },
		{ uid: true },
	);
	return {
		total: uids.length,
		messages: messages
			.map(summarize)
			.sort((left, right) => right.uid - left.uid),
	};
}

/** Loads only the text, since attachments can be big. */
async function readEmail(inbox: Inbox, uid: string) {
	const message = await inbox.fetchOne(
		uid,
		{ uid: true, flags: true, envelope: true, bodyStructure: true },
		{ uid: true },
	);
	if (!message) throw new HttpError(404, `No message with uid ${uid}`);

	const parts = partsOf(message.bodyStructure);
	const isBody = ({ type, disposition }: MessageStructureObject) =>
		type.startsWith('text/') && disposition !== 'attachment';
	const bodies = parts.filter(isBody);
	const html = bodies.filter(({ type }) => type === 'text/html');
	const texts: string[] = [];
	for (const { part, type } of html.length > 0 ? html : bodies) {
		const { content } = await inbox.download(uid, part ?? '1', { uid: true });
		if (content) texts.push(toReadable(await text(content), type));
	}
	return {
		...summarize(message),
		text: shorten(texts.join('\n\n')),
		attachments: parts
			.filter((part) => !isBody(part))
			.map(({ part, type, size, parameters, dispositionParameters }) => ({
				part: part ?? '1',
				filename: dispositionParameters?.filename ?? parameters?.name,
				contentType: type,
				bytes: size,
			})),
	};
}

function partsOf(node?: MessageStructureObject): MessageStructureObject[] {
	if (!node) return [];
	return node.type.startsWith('multipart/')
		? (node.childNodes ?? []).flatMap(partsOf)
		: [node];
}

function summarize({ uid, flags, envelope }: FetchMessageObject) {
	return {
		uid,
		date: envelope?.date,
		from: formatAddresses(envelope?.from),
		senderDomain: envelope?.from?.[0]?.address?.split('@').at(-1) ?? '',
		to: formatAddresses(envelope?.to),
		cc: formatAddresses(envelope?.cc),
		subject: envelope?.subject,
		seen: flags?.has('\\Seen'),
	};
}

function formatAddresses(addresses: MessageAddressObject[] = []): string {
	return addresses
		.map(({ name, address }) => (name ? `${name} <${address}>` : address))
		.join(', ');
}

function toReadable(content: string, type: string): string {
	return type === 'text/html'
		? convert(content, { selectors: [{ selector: 'img', format: 'skip' }] })
		: content;
}

function shorten(content: string): string {
	return content.length > MAX_TEXT_CHARACTERS
		? `${content.slice(0, MAX_TEXT_CHARACTERS)}\n[The rest is cut off]`
		: content;
}

function describe(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const { responseText } = error as Error & { responseText?: string };
	return responseText || error.message;
}
