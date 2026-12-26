import { ImapFlow } from 'imapflow';
import PostalMime from 'postal-mime';
import { type LoginsConfig, readSecret } from './config.ts';
import { siteOf } from './websites.ts';

const IMAP_TIMEOUT_MS = 20_000; // 20 seconds
const CODE_MAX_AGE_MS = 10 * 60_000; // 10 minutes
const SEARCH_LIMIT = 10;
const MAX_CODES = 5;
const CODE = /(?<!\d)\d{4,8}(?!\d)/g;
const HIDDEN_HTML = /<(script|style|head)\b.*?<\/\1\s*>/gis;
const HTML_TAG_OR_ENTITY = /<[^>]+>|&#?\w+;/g;

export type Inbox = Pick<
	ImapFlow,
	'mailboxOpen' | 'search' | 'fetchAll' | 'fetchOne' | 'logout' | 'close'
>;

/** Codes from the newest email one of the sites sent in the last 10 minutes. */
export async function findEmailedCodes(
	inbox: Inbox,
	sites: string[],
): Promise<{ codes: string[]; received?: string }> {
	const oldest = new Date(Date.now() - CODE_MAX_AGE_MS);
	// Read-only, so nothing gets marked as read
	await inbox.mailboxOpen('INBOX', { readOnly: true });
	const uids = (await inbox.search({ since: oldest }, { uid: true })) || [];
	const newest = uids
		.sort((left, right) => right - left)
		.slice(0, SEARCH_LIMIT);
	if (newest.length === 0) return { codes: [] };

	const messages = await inbox.fetchAll(
		newest.join(','),
		{ uid: true, envelope: true },
		{ uid: true },
	);
	const match = messages
		.sort((left, right) => right.uid - left.uid)
		.find(({ envelope }) => {
			const sender = envelope?.from?.[0]?.address?.split('@').at(-1);
			return (
				sender &&
				sites.includes(siteOf(sender)) &&
				envelope?.date &&
				new Date(envelope.date) >= oldest
			);
		});
	if (!match) return { codes: [] };

	const message = await inbox.fetchOne(
		String(match.uid),
		{ source: true },
		{ uid: true },
	);
	const source = message ? message.source : undefined;
	const email = await PostalMime.parse(source ?? '');
	const text = email.text?.trim() || htmlToText(email.html ?? '');
	const year = String(new Date().getFullYear());
	const codes = `${email.subject ?? ''}\n${text}`.match(CODE) ?? [];
	return {
		codes: [...new Set(codes)]
			.filter((code) => code !== year)
			.slice(0, MAX_CODES),
		received: new Date(match.envelope?.date ?? 0).toISOString(),
	};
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

function htmlToText(html: string): string {
	return html.replace(HIDDEN_HTML, ' ').replace(HTML_TAG_OR_ENTITY, ' ');
}
