import type { Departure, Stop, Stopover, TransitApi, Trip } from './bvg.ts';
import type { CommuteLeg } from './config.ts';

const EXTRA_GAP_ALERT_MINUTES = 10;
const TRIP_FETCH_CONCURRENCY = 4;
const IGNORED_WARNING_PATTERN =
	/elevator|escalator|\blift\b|aufzug|fahrtreppe|rolltreppe/i;

type Classification =
	| { kind: 'usable'; time: string }
	| { kind: 'cancelled' }
	| { kind: 'ends-early'; endsAt?: string }
	| { kind: 'other-direction' };

export interface LegReport {
	leg: CommuteLeg;
	from: string;
	to: string;
	windowStart: Date;
	windowEnd: Date;
	planned: number;
	usable: number;
	cancelled: number;
	endsEarly: number;
	endStops: string[];
	maxGapMinutes: number;
	plannedMaxGapMinutes: number;
	warnings: string[];
	affected: boolean;
}

export async function checkLeg({
	api,
	leg,
	windowStart,
	windowMinutes,
}: {
	api: TransitApi;
	leg: CommuteLeg;
	windowStart: Date;
	windowMinutes: number;
}): Promise<LegReport> {
	const windowEnd = new Date(windowStart.getTime() + windowMinutes * 60_000);
	const [from, to, departures] = await Promise.all([
		api.stop(leg.from),
		api.stop(leg.to),
		api.departures({
			stopId: leg.from,
			when: windowStart,
			durationMinutes: windowMinutes,
		}),
	]);
	const lineDepartures = departures.filter(
		(departure) => departure.line.name === leg.line,
	);
	const trips = await mapWithConcurrency({
		items: lineDepartures,
		concurrency: TRIP_FETCH_CONCURRENCY,
		mapper: (departure) => api.trip(departure.tripId).catch(() => undefined),
	});

	const classified = resolveUnknownDirections(
		lineDepartures.map((departure, index) => ({
			departure,
			classification: classify({
				departure,
				trip: trips[index],
				leg,
				from,
				to,
			}),
		})),
	);

	const ours = classified.filter(
		({ classification }) => classification.kind !== 'other-direction',
	);
	const usableTimes = ours.flatMap(({ classification }) =>
		classification.kind === 'usable' ? [classification.time] : [],
	);
	const plannedTimes = ours.flatMap(({ departure }) =>
		departure.plannedWhen ? [departure.plannedWhen] : [],
	);
	const endStops = new Set(
		ours.flatMap(({ classification }) =>
			classification.kind === 'ends-early' && classification.endsAt
				? [classification.endsAt]
				: [],
		),
	);

	const maxGapMinutes = longestGapMinutes({
		times: usableTimes,
		windowStart,
		windowEnd,
	});
	const plannedMaxGapMinutes = longestGapMinutes({
		times: plannedTimes,
		windowStart,
		windowEnd,
	});

	return {
		leg,
		from: from.name,
		to: to.name,
		windowStart,
		windowEnd,
		planned: ours.length,
		usable: usableTimes.length,
		cancelled: count(ours, 'cancelled'),
		endsEarly: count(ours, 'ends-early'),
		endStops: [...endStops],
		maxGapMinutes,
		plannedMaxGapMinutes,
		warnings: collectWarnings(ours.map(({ departure }) => departure)),
		affected:
			usableTimes.length === 0 ||
			maxGapMinutes >= plannedMaxGapMinutes + EXTRA_GAP_ALERT_MINUTES,
	};
}

function classify({
	departure,
	trip,
	leg,
	from,
	to,
}: {
	departure: Departure;
	trip: Trip | undefined;
	leg: CommuteLeg;
	from: Stop;
	to: Stop;
}): Classification | undefined {
	const stopovers = trip?.stopovers;
	if (!stopovers) return undefined;

	const fromIndex = findFromIndex({
		stopovers,
		fromId: leg.from,
		plannedWhen: departure.plannedWhen,
	});
	if (fromIndex === -1) return undefined;

	const toIndex = stopovers.findIndex(
		(stopover, index) => index > fromIndex && stopover.stop.id === leg.to,
	);

	if (
		toIndex === -1 &&
		continuesAroundLoop({ stopovers, fromIndex, toId: leg.to })
	) {
		if (
			departure.cancelled ||
			trip.cancelled ||
			stopovers[fromIndex].cancelled
		) {
			return { kind: 'cancelled' };
		}
		if (stopovers[stopovers.length - 1].cancelled) {
			return {
				kind: 'ends-early',
				endsAt: lastServedStop({
					stopovers,
					fromIndex,
					beforeIndex: stopovers.length,
				}),
			};
		}
		const time = departure.when ?? departure.plannedWhen;
		return time ? { kind: 'usable', time } : { kind: 'cancelled' };
	}

	if (toIndex === -1) {
		if (!headsTowards({ stopovers, fromIndex, from, to })) {
			return { kind: 'other-direction' };
		}
		return departure.cancelled || trip.cancelled
			? { kind: 'cancelled' }
			: {
					kind: 'ends-early',
					endsAt: lastServedStop({
						stopovers,
						fromIndex,
						beforeIndex: stopovers.length,
					}),
				};
	}

	if (departure.cancelled || trip.cancelled || stopovers[fromIndex].cancelled) {
		return { kind: 'cancelled' };
	}
	if (stopovers[toIndex].cancelled) {
		return {
			kind: 'ends-early',
			endsAt: lastServedStop({ stopovers, fromIndex, beforeIndex: toIndex }),
		};
	}

	const time = departure.when ?? departure.plannedWhen;
	return time ? { kind: 'usable', time } : { kind: 'cancelled' };
}

function resolveUnknownDirections(
	classified: {
		departure: Departure;
		classification: Classification | undefined;
	}[],
): { departure: Departure; classification: Classification }[] {
	const ourDirections = new Set(
		classified.flatMap(({ departure, classification }) =>
			classification &&
			classification.kind !== 'other-direction' &&
			departure.direction
				? [departure.direction]
				: [],
		),
	);

	return classified.map(({ departure, classification }) => ({
		departure,
		classification:
			classification ?? classifyByDirection(departure, ourDirections),
	}));
}

function classifyByDirection(
	departure: Departure,
	ourDirections: Set<string>,
): Classification {
	if (!departure.direction || !ourDirections.has(departure.direction)) {
		return { kind: 'other-direction' };
	}
	const time = departure.when ?? departure.plannedWhen;
	return !departure.cancelled && time
		? { kind: 'usable', time }
		: { kind: 'cancelled' };
}

function findFromIndex({
	stopovers,
	fromId,
	plannedWhen,
}: {
	stopovers: Stopover[];
	fromId: string;
	plannedWhen: string | null;
}): number {
	const exact = stopovers.findIndex(
		(stopover) =>
			stopover.stop.id === fromId &&
			plannedWhen !== null &&
			stopover.plannedDeparture !== undefined &&
			stopover.plannedDeparture !== null &&
			Date.parse(stopover.plannedDeparture) === Date.parse(plannedWhen),
	);
	if (exact !== -1) return exact;
	return stopovers.findIndex((stopover) => stopover.stop.id === fromId);
}

function continuesAroundLoop({
	stopovers,
	fromIndex,
	toId,
}: {
	stopovers: Stopover[];
	fromIndex: number;
	toId: string;
}): boolean {
	const first = stopovers[0];
	const last = stopovers[stopovers.length - 1];
	if (stopovers.length < 3 || first.stop.id !== last.stop.id) return false;
	return stopovers.some(
		(stopover, index) =>
			index > 0 && index < fromIndex && stopover.stop.id === toId,
	);
}

function headsTowards({
	stopovers,
	fromIndex,
	from,
	to,
}: {
	stopovers: Stopover[];
	fromIndex: number;
	from: Stop;
	to: Stop;
}): boolean {
	const next = stopovers[fromIndex + 1]?.stop;
	const fromLocation = from.location ?? stopovers[fromIndex].stop.location;
	if (!next?.location || !fromLocation || !to.location) return false;
	return (
		distanceKm(next.location, to.location) <
		distanceKm(fromLocation, to.location)
	);
}

function lastServedStop({
	stopovers,
	fromIndex,
	beforeIndex,
}: {
	stopovers: Stopover[];
	fromIndex: number;
	beforeIndex: number;
}): string | undefined {
	for (let index = beforeIndex - 1; index > fromIndex; index--) {
		if (!stopovers[index].cancelled) return stopovers[index].stop.name;
	}
	return undefined;
}

function longestGapMinutes({
	times,
	windowStart,
	windowEnd,
}: {
	times: string[];
	windowStart: Date;
	windowEnd: Date;
}): number {
	const start = windowStart.getTime();
	const end = windowEnd.getTime();
	const points = [
		start,
		...times
			.map((time) => Date.parse(time))
			.filter((time) => time >= start && time <= end),
		end,
	].sort((first, second) => first - second);

	let longest = 0;
	for (let index = 1; index < points.length; index++) {
		longest = Math.max(longest, points[index] - points[index - 1]);
	}
	return Math.round(longest / 60_000);
}

function collectWarnings(departures: Departure[]): string[] {
	const warnings = new Set<string>();
	for (const departure of departures) {
		for (const remark of departure.remarks ?? []) {
			if (remark.type !== 'warning') continue;
			const text = [remark.summary, remark.text].filter(Boolean).join(': ');
			if (text && !IGNORED_WARNING_PATTERN.test(text)) warnings.add(text);
		}
	}
	return [...warnings];
}

function count(
	entries: { classification: Classification }[],
	kind: Classification['kind'],
): number {
	return entries.filter(({ classification }) => classification.kind === kind)
		.length;
}

function distanceKm(
	first: { latitude: number; longitude: number },
	second: { latitude: number; longitude: number },
): number {
	const EARTH_RADIUS_KM = 6371;
	const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
	const latitudeDelta = toRadians(second.latitude - first.latitude);
	const longitudeDelta = toRadians(second.longitude - first.longitude);
	const haversine =
		Math.sin(latitudeDelta / 2) ** 2 +
		Math.cos(toRadians(first.latitude)) *
			Math.cos(toRadians(second.latitude)) *
			Math.sin(longitudeDelta / 2) ** 2;
	return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(haversine));
}

async function mapWithConcurrency<Input, Output>({
	items,
	concurrency,
	mapper,
}: {
	items: Input[];
	concurrency: number;
	mapper: (item: Input) => Promise<Output>;
}): Promise<Output[]> {
	const results: Output[] = new Array(items.length);
	let nextIndex = 0;
	const workers = Array.from(
		{ length: Math.min(concurrency, items.length) },
		async () => {
			while (nextIndex < items.length) {
				const index = nextIndex++;
				results[index] = await mapper(items[index]);
			}
		},
	);
	await Promise.all(workers);
	return results;
}
