import { convert } from 'html-to-text';
import { ImapFlow } from 'imapflow';
import PostalMime from 'postal-mime';
import { type LoginsConfig, readSecret } from './config.ts';
import { siteOf } from './websites.ts';

const IMAP_TIMEOUT_MS = 20_000; // 20 seconds
const EMAIL_MAX_AGE_MS = 10 * 60_000; // 10 minutes
const SEARCH_LIMIT = 10;

export type Inbox = Pick<
	ImapFlow,
	'mailboxOpen' | 'search' | 'fetchAll' | 'fetchOne' | 'logout' | 'close'
>;

/** The newest email one of the sites sent in the last 10 minutes. */
export async function findLoginEmail(inbox: Inbox, sites: string[]) {
	const oldest = new Date(Date.now() - EMAIL_MAX_AGE_MS);
	// Read-only, so nothing gets marked as read
	await inbox.mailboxOpen('INBOX', { readOnly: true });
	const uids = (await inbox.search({ since: oldest }, { uid: true })) || [];
	const newest = uids
		.sort((left, right) => right - left)
		.slice(0, SEARCH_LIMIT);
	if (newest.length === 0) return undefined;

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
	if (!match) return undefined;

	const message = await inbox.fetchOne(
		String(match.uid),
		{ source: true },
		{ uid: true },
	);
	const email = await PostalMime.parse(message ? (message.source ?? '') : '');
	return {
		subject: email.subject,
		text: email.html ? convert(email.html) : email.text,
		received: match.envelope?.date,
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
