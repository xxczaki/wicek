const FILL_URL = 'http://logins.broker/fill';
const FILE_URL = 'http://logins.broker/file';

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
	if (!sender.url) return false;
	if (message?.type === 'fill') {
		requestValue(message.placeholder, sender.url).then(sendResponse);
		return true;
	}
	if (message?.type === 'file') {
		requestFile(sender.url).then(sendResponse);
		return true;
	}
	return false;
});

async function requestValue(placeholder, pageUrl) {
	const result = await askBroker(FILL_URL, { placeholder, url: pageUrl });
	return typeof result?.value === 'string' ? result.value : null;
}

async function requestFile(pageUrl) {
	const result = await askBroker(FILE_URL, { url: pageUrl });
	const isFile =
		typeof result?.name === 'string' && typeof result?.data === 'string';
	return isFile ? { name: result.name, data: result.data } : null;
}

async function askBroker(url, body) {
	try {
		const response = await fetch(url, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
		return response.ok ? await response.json() : null;
	} catch {
		return null;
	}
}
