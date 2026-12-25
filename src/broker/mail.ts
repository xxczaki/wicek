import { decodeHTML } from 'entities';
import { type FetchMessageObject, ImapFlow, type SearchObject } from 'imapflow';
import PostalMime, { type Address, type Email } from 'postal-mime';
import { type MailAccount, readSecret } from './config.ts';
import {
	jsonReply,
	type ProxyRequest,
	type Reply,
	ReplyError,
} from './proxy.ts';

const IMAPS_PORT = 993;
const IMAP_TIMEOUT_MS = 20_000;
const DEFAULT_FOLDER = 'INBOX';
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const MAX_BODY_CHARACTERS = 20_000;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const SUMMARY_HEADERS = ['from', 'to', 'cc', 'subject', 'date'];
const FOLDER_ROLES = ['sent', 'drafts', 'junk', 'trash', 'archive'];
const CONTROL_CHARACTERS = /\p{Cc}/u;
const HIDDEN_HTML = /<(script|style|head)\b.*?<\/\1\s*>/gis;
const LINE_BREAK_HTML = /<br\s*\/?>|<\/(?:p|div|tr|li|h[1-6]|table)\s*>/gi;
const HTML_TAG = /<[^>]+>/g;
const REPEATED_BLANK_LINES = /\n[ \t\r\f\v]*(?:\n[ \t\r\f\v]*)+/g;

type Params = Partial<Record<string, string>>;

export type Mailbox = ImapFlow & AsyncDisposable;

const ENDPOINTS: Record<
	string,
	(mailbox: ImapFlow, params: Params) => Promise<object>
> = {
	'/folders': listFolders,
	'/search': searchMessages,
	'/message': readMessage,
};

/**
 * Answers mail requests without ever changing the mailbox: folders are opened with EXAMINE,
 * and messages are fetched with BODY.PEEK, which doesn't mark them as read.
 */
export async function answerMail(
	{ method, path }: ProxyRequest,
	account: MailAccount,
	connect = openMailbox,
): Promise<Reply> {
	if (method !== 'GET') {
		return jsonReply(405, { error: 'The mail gateway is read-only' });
	}
	const { pathname, searchParams } = new URL(path, 'http://imap.broker');
	const endpoint = ENDPOINTS[pathname];
	if (!endpoint && pathname !== '/attachment') {
		return jsonReply(404, {
			error: `Unknown endpoint ${pathname}`,
			endpoints: [...Object.keys(ENDPOINTS), '/attachment'],
		});
	}
	const params: Params = Object.fromEntries(searchParams);
	if (
		Object.values(params).some((value) => CONTROL_CHARACTERS.test(value ?? ''))
	) {
		return jsonReply(400, { error: 'Control characters are not allowed' });
	}

	try {
		await using mailbox = await connect(account);
		return endpoint
			? jsonReply(200, await endpoint(mailbox, params))
			: await downloadAttachment(mailbox, params);
	} catch (error) {
		if (error instanceof ReplyError) throw error;
		throw new ReplyError(502, `IMAP request failed: ${describe(error)}`);
	}
}

export async function openMailbox(
	account: MailAccount,
	server: { host: string; port: number; secure: boolean } = {
		host: account.server,
		port: IMAPS_PORT,
		secure: true,
	},
): Promise<Mailbox> {
	const client = new ImapFlow({
		...server,
		auth: {
			user: readSecret(account.usernameFile),
			pass: readSecret(account.passwordFile),
		},
		logger: false,
		disableAutoIdle: true,
		disableAutoEnable: true,
		disableCompression: true,
		connectionTimeout: IMAP_TIMEOUT_MS,
		greetingTimeout: IMAP_TIMEOUT_MS,
		socketTimeout: IMAP_TIMEOUT_MS,
	});
	// Commands reject on their own. Without a listener, this event would end the process.
	client.on('error', () => {});
	await client.connect();
	return Object.assign(client, {
		[Symbol.asyncDispose]: () => client.logout().catch(() => client.close()),
	});
}

async function listFolders(mailbox: ImapFlow) {
	const folders = await mailbox.list({ listOnly: true });
	return {
		folders: folders
			.filter(({ flags }) => !flags.has('\\Noselect'))
			.map(({ path, flags }) => ({
				name: path,
				role:
					FOLDER_ROLES.find((role) =>
						[...flags].some((flag) => flag.toLowerCase() === `\\${role}`),
					) ?? null,
			})),
	};
}

export async function searchMessages(mailbox: ImapFlow, params: Params) {
	const criteria = parseCriteria(params);
	const limit = parseLimit(params.limit);
	await examine(mailbox, params.folder);

	const uids = (await mailbox.search(criteria, { uid: true })) || [];
	uids.sort((left, right) => left - right);
	const newest = uids.slice(-limit);
	if (newest.length === 0) return { total: 0, messages: [] };

	const fetched = await mailbox.fetchAll(
		newest.join(','),
		{ uid: true, flags: true, headers: SUMMARY_HEADERS },
		{ uid: true },
	);
	const messages = await Promise.all(
		fetched.map(async (message) =>
			summarize(message, await PostalMime.parse(message.headers ?? '')),
		),
	);
	return {
		total: uids.length,
		messages: messages.sort((left, right) => right.uid - left.uid),
	};
}

export async function readMessage(mailbox: ImapFlow, params: Params) {
	const { message, email } = await fetchMessage(mailbox, params);
	const text = email.text?.trim() || htmlToText(email.html ?? '');
	return {
		...summarize(message, email),
		text: text.slice(0, MAX_BODY_CHARACTERS),
		truncated: text.length > MAX_BODY_CHARACTERS,
		attachments: email.attachments.map(({ filename, mimeType, content }) => ({
			filename,
			contentType: mimeType,
			bytes: toBytes(content).length,
		})),
	};
}

async function downloadAttachment(
	mailbox: ImapFlow,
	params: Params,
): Promise<Reply> {
	const index = parseNumber(
		params.index,
		'index must be a number from /message attachments',
	);
	const { email } = await fetchMessage(mailbox, params);
	const attachment = email.attachments[index];
	if (!attachment) throw new ReplyError(404, `No attachment at index ${index}`);
	const content = toBytes(attachment.content);
	if (content.length > MAX_ATTACHMENT_BYTES) {
		throw new ReplyError(
			413,
			`Attachment is larger than ${MAX_ATTACHMENT_BYTES} bytes`,
		);
	}
	return {
		status: 200,
		headers: {
			'content-type': attachment.mimeType,
			'x-filename': encodeURIComponent(
				attachment.filename || `attachment-${index}`,
			),
		},
		body: content,
	};
}

async function fetchMessage(mailbox: ImapFlow, params: Params) {
	const uid = parseNumber(params.uid, 'uid must be a number from /search');
	await examine(mailbox, params.folder);
	const message = await mailbox.fetchOne(
		String(uid),
		{ uid: true, flags: true, source: true },
		{ uid: true },
	);
	if (!message) throw new ReplyError(404, `No message with uid ${uid}`);
	return { message, email: await PostalMime.parse(message.source ?? '') };
}

async function examine(mailbox: ImapFlow, folder = DEFAULT_FOLDER) {
	try {
		await mailbox.mailboxOpen(folder, { readOnly: true });
	} catch (error) {
		if (!mailbox.usable) throw error;
		throw new ReplyError(404, `Cannot open folder ${JSON.stringify(folder)}`);
	}
}

function parseCriteria(params: Params): SearchObject {
	const criteria: SearchObject = {};
	if (params.from) criteria.from = params.from;
	if (params.to) criteria.to = params.to;
	if (params.subject) criteria.subject = params.subject;
	if (params.text) criteria.text = params.text;
	if (params.since) criteria.since = parseDate(params.since);
	if (params.before) criteria.before = parseDate(params.before);
	if (['1', 'true'].includes(params.unseen ?? '')) criteria.seen = false;
	return Object.keys(criteria).length > 0 ? criteria : { all: true };
}

function parseLimit(value: string | undefined): number {
	if (value === undefined) return DEFAULT_SEARCH_LIMIT;
	const message = `limit must be between 1 and ${MAX_SEARCH_LIMIT}`;
	const limit = parseNumber(value, message);
	if (limit < 1 || limit > MAX_SEARCH_LIMIT) throw new ReplyError(400, message);
	return limit;
}

function parseNumber(value: string | undefined, message: string): number {
	if (!/^\d{1,10}$/.test(value ?? '')) throw new ReplyError(400, message);
	return Number(value);
}

function parseDate(value: string): Date {
	const date = new Date(`${value}T00:00:00Z`);
	const isValid =
		/^\d{4}-\d\d-\d\d$/.test(value) &&
		!Number.isNaN(date.getTime()) &&
		date.toISOString().startsWith(value);
	if (!isValid) {
		throw new ReplyError(400, `Dates must be YYYY-MM-DD, got ${value}`);
	}
	return date;
}

function summarize({ uid, flags }: FetchMessageObject, email: Email) {
	return {
		uid,
		date: formatDate(email.headers.find(({ key }) => key === 'date')?.value),
		from: formatAddresses(email.from && [email.from]),
		senderDomain: email.from?.address?.split('@').at(-1)?.toLowerCase() ?? '',
		to: formatAddresses(email.to),
		cc: formatAddresses(email.cc),
		subject: email.subject ?? '',
		seen: flags?.has('\\Seen') ?? false,
	};
}

function formatAddresses(addresses: Address[] = []): string {
	return addresses
		.map(({ name, address, group }) => {
			if (group) return `${name}: ${formatAddresses(group)};`;
			return name ? `${name} <${address}>` : address;
		})
		.join(', ');
}

/** ISO 8601 in the sender's own time zone. */
function formatDate(value: string | undefined): string | null {
	if (!value) return null;
	const time = Date.parse(value.replace(/\(.*?\)/g, ''));
	if (Number.isNaN(time)) return value;
	const [, sign, hours, minutes] = /([+-])(\d\d)(\d\d)\b/.exec(value) ?? [
		'',
		'+',
		'00',
		'00',
	];
	const offsetMs =
		(Number(hours) * 60 + Number(minutes)) * 60_000 * (sign === '-' ? -1 : 1);
	const local = new Date(time + offsetMs).toISOString().slice(0, 19);
	return `${local}${sign}${hours}:${minutes}`;
}

function htmlToText(html: string): string {
	const text = html
		.replace(HIDDEN_HTML, '')
		.replace(LINE_BREAK_HTML, '\n')
		.replace(HTML_TAG, '');
	return decodeHTML(text).replace(REPEATED_BLANK_LINES, '\n\n').trim();
}

function toBytes(content: string | ArrayBuffer | Uint8Array): Uint8Array {
	return typeof content === 'string'
		? Buffer.from(content)
		: new Uint8Array(content);
}

function describe(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const { responseText } = error as Error & { responseText?: string };
	return responseText || error.message;
}
