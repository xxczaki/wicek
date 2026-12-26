import type { AutofillBehavior, Website } from '@1password/sdk';
import { getDomain } from 'tldts';

const HTTPS_PORT = 443;

/** A URL saved in a login, with 1Password's setting for where it may be filled. */
export interface SavedWebsite {
	url: URL;
	behavior: `${AutofillBehavior}`;
}

export function parseWebsite({
	url,
	autofillBehavior,
}: Pick<Website, 'url'> & {
	autofillBehavior: SavedWebsite['behavior'];
}): SavedWebsite | undefined {
	const href = url.includes('://') ? url : `https://${url}`;
	return URL.canParse(href) && new URL(href).hostname
		? { url: new URL(href), behavior: autofillBehavior }
		: undefined;
}

export function canFill(
	websites: SavedWebsite[],
	host: string,
	port: number,
): boolean {
	const isNever = websites.some(
		({ url, behavior }) => behavior === 'Never' && url.hostname === host,
	);
	if (isNever) return false;
	return websites.some(({ url, behavior }) => {
		if (behavior === 'AnywhereOnWebsite') {
			return siteOf(url.hostname) === siteOf(host);
		}
		return (
			behavior === 'ExactDomain' &&
			url.hostname === host &&
			portOf(url) === port
		);
	});
}

/** Hosts where the login works. Hosts below a site work too, unless the URL is host-only. */
export function sitesOf(websites: SavedWebsite[]): string[] {
	return unique(
		websites
			.filter(({ behavior }) => behavior !== 'Never')
			.map(({ url, behavior }) =>
				behavior === 'ExactDomain' ? url.hostname : siteOf(url.hostname),
			),
	);
}

export function domainsOf(websites: SavedWebsite[]): string[] {
	return unique(
		websites
			.filter(({ behavior }) => behavior !== 'Never')
			.map(({ url }) => url.hostname.replace(/^www\./, '')),
	);
}

/**
 * The registrable domain, e.g. canny.io for app.canny.io. With private suffixes,
 * one.github.io and two.github.io are different sites.
 */
export function siteOf(host: string): string {
	return getDomain(host, { allowPrivateDomains: true }) ?? host.toLowerCase();
}

/** Whether the page is at or below a saved login page. A bare domain never counts. */
export function isLoginPage(
	{ url, behavior }: SavedWebsite,
	page: URL,
): boolean {
	const loginPath = url.pathname.replace(/\/+$/, '');
	return (
		behavior !== 'Never' &&
		url.protocol === 'https:' &&
		loginPath !== '' &&
		url.hostname === page.hostname &&
		(page.pathname === loginPath || page.pathname.startsWith(`${loginPath}/`))
	);
}

export function portOf(url: URL): number {
	return Number(url.port || HTTPS_PORT);
}

function unique(values: string[]): string[] {
	return [...new Set(values)].sort();
}
