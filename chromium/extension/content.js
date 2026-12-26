const PLACEHOLDER =
	/^WICEK_LOGIN_[a-z0-9]+_(?:USERNAME@wicek\.invalid|PASSWORD)$/i;
const PLACEHOLDER_START = 'WICEK_LOGIN_';
const pendingFields = new WeakSet();
const removedMaxLengths = new WeakMap();

window.addEventListener('input', fillPlaceholder, true);
window.addEventListener('change', fillPlaceholder, true);
window.addEventListener('click', attachLoginFile, true);

async function fillPlaceholder(event) {
	const field = event.target;
	if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement))
		return;
	adjustMaxLength(field);
	const placeholder = field.value.trim();
	if (!PLACEHOLDER.test(placeholder) || pendingFields.has(field)) return;

	pendingFields.add(field);
	try {
		const error = await fill(field, placeholder);
		await chrome.runtime.sendMessage({ type: 'filled', placeholder, error });
	} finally {
		pendingFields.delete(field);
	}
}

/** Returns what went wrong, or undefined. */
async function fill(field, placeholder) {
	const { value, error } = await chrome.runtime.sendMessage({
		type: 'fill',
		placeholder,
	});
	if (error) return error;
	if (field.value.trim() !== placeholder || !field.isConnected) {
		return 'The field changed before it could be filled';
	}
	setValue(field, value);
	if (['', placeholder].includes(field.value.trim())) {
		return 'The page removed the filled value';
	}
}

async function attachLoginFile(event) {
	const field = event.target;
	if (!(field instanceof HTMLInputElement) || field.type !== 'file') return;
	event.preventDefault();

	const file = await chrome.runtime.sendMessage({ type: 'file' });
	if (file.error) return;
	const bytes = Uint8Array.from(atob(file.data), (character) =>
		character.charCodeAt(0),
	);
	const transfer = new DataTransfer();
	transfer.items.add(new File([bytes], file.name));
	field.files = transfer.files;
	field.dispatchEvent(new Event('input', { bubbles: true }));
	field.dispatchEvent(new Event('change', { bubbles: true }));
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
