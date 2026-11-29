const PLACEHOLDER =
	/^WICEK_LOGIN_[a-z0-9]+_(?:USERNAME@wicek\.invalid|PASSWORD|OTP)$/i;
const PLACEHOLDER_START = 'WICEK_LOGIN_';
const pendingFields = new WeakSet();
const removedMaxLengths = new WeakMap();

window.addEventListener('input', fillPlaceholder, true);
window.addEventListener('change', fillPlaceholder, true);

async function fillPlaceholder(event) {
	const field = event.target;
	if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement))
		return;
	adjustMaxLength(field);
	const placeholder = field.value.trim();
	if (!PLACEHOLDER.test(placeholder) || pendingFields.has(field)) return;

	pendingFields.add(field);
	try {
		const value = await chrome.runtime.sendMessage({ type: 'fill', placeholder });
		if (value !== null && field.value.trim() === placeholder) {
			setValue(field, value);
		}
	} finally {
		pendingFields.delete(field);
	}
}

function adjustMaxLength(field) {
	const typed = field.value.toUpperCase();
	const isPlaceholderStart =
		typed.length > 0 &&
		(PLACEHOLDER_START.startsWith(typed) || typed.startsWith(PLACEHOLDER_START));
	if (isPlaceholderStart) removeMaxLength(field);
	else restoreMaxLength(field);
}

function removeMaxLength(field) {
	if (field.maxLength <= 0 || removedMaxLengths.has(field)) return;
	removedMaxLengths.set(field, field.maxLength);
	field.removeAttribute('maxlength');
}

function restoreMaxLength(field) {
	const maxLength = removedMaxLengths.get(field);
	if (maxLength === undefined) return;
	removedMaxLengths.delete(field);
	field.maxLength = maxLength;
}

function setValue(field, value) {
	const prototype = Object.getPrototypeOf(field);
	Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value);
	field.dispatchEvent(new Event('input', { bubbles: true }));
	field.dispatchEvent(new Event('change', { bubbles: true }));
}
