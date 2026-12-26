// The login service (src/logins.ts) in the same pod
const LOGIN_SERVICE_URL = 'http://127.0.0.1:3129';
const ENDPOINTS = { fill: '/fill', filled: '/filled', file: '/file' };

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	const endpoint = ENDPOINTS[message?.type];
	if (!endpoint || !sender.url) return false;
	// The URL comes from Chrome, so a page can't pretend to be another website
	ask(endpoint, { ...message, url: sender.url }).then(sendResponse);
	return true;
});

async function ask(endpoint, body) {
	try {
		const response = await fetch(LOGIN_SERVICE_URL + endpoint, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
		return await response.json();
	} catch {
		return { error: "The login service doesn't answer" };
	}
}
