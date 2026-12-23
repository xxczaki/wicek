import logger from '../utils/logger.ts';

export const BVG_API_URL = 'https://v6.bvg.transport.rest';

const REQUEST_TIMEOUT_MS = 15_000;
const REQUEST_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2_000;
const MAX_DEPARTURE_RESULTS = 1_000;

export interface Stop {
	id: string;
	name: string;
	location?: { latitude: number; longitude: number };
}

export interface Remark {
	id?: string;
	type: string;
	summary?: string | null;
	text?: string | null;
}

export interface Departure {
	tripId: string;
	stop: Stop;
	when: string | null;
	plannedWhen: string | null;
	delay: number | null;
	direction: string | null;
	cancelled?: boolean;
	line: { name: string };
	remarks?: Remark[];
}

export interface Stopover {
	stop: Stop;
	plannedDeparture?: string | null;
	cancelled?: boolean;
}

export interface Trip {
	id: string;
	cancelled?: boolean;
	stopovers?: Stopover[];
}

export interface TransitApi {
	stop(stopId: string): Promise<Stop>;
	departures(options: {
		stopId: string;
		when: Date;
		durationMinutes: number;
	}): Promise<Departure[]>;
	trip(tripId: string): Promise<Trip>;
}

export const bvgApi: TransitApi = {
	stop(stopId) {
		return getJson<Stop>(`/stops/${encodeURIComponent(stopId)}`);
	},
	async departures({ stopId, when, durationMinutes }) {
		const params = new URLSearchParams({
			when: when.toISOString(),
			duration: String(durationMinutes),
			results: String(MAX_DEPARTURE_RESULTS),
			remarks: 'true',
			linesOfStops: 'false',
			language: 'en',
		});
		const body = await getJson<{ departures: Departure[] }>(
			`/stops/${encodeURIComponent(stopId)}/departures?${params}`,
		);
		return body.departures;
	},
	async trip(tripId) {
		const params = new URLSearchParams({
			stopovers: 'true',
			remarks: 'false',
			polyline: 'false',
			language: 'en',
		});
		const body = await getJson<{ trip: Trip }>(
			`/trips/${encodeURIComponent(tripId)}?${params}`,
		);
		return body.trip;
	},
};

async function getJson<T>(path: string): Promise<T> {
	let lastError: unknown;
	for (let attempt = 1; attempt <= REQUEST_ATTEMPTS; attempt++) {
		try {
			const response = await fetch(`${BVG_API_URL}${path}`, {
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			if (!response.ok) throw new Error(`BVG API returned ${response.status}`);
			return (await response.json()) as T;
		} catch (error) {
			lastError = error;
			logger.warn({ error, path, attempt }, 'BVG API request failed');
			if (attempt < REQUEST_ATTEMPTS) {
				await new Promise((resolve) =>
					setTimeout(resolve, RETRY_DELAY_MS * attempt),
				);
			}
		}
	}
	throw lastError;
}
