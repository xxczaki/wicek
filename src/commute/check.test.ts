import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Departure, Stop, TransitApi, Trip } from './bvg.ts';
import { checkLeg } from './check.ts';

const STOPS: Record<string, Stop> = {
	pankow: stop({
		id: 'pankow',
		name: 'S+U Pankow',
		latitude: 52.567,
		longitude: 13.412,
	}),
	senefelder: stop({
		id: 'senefelder',
		name: 'U Senefelderplatz',
		latitude: 52.532,
		longitude: 13.412,
	}),
	rosaLuxemburg: stop({
		id: 'rosa',
		name: 'U Rosa-Luxemburg-Platz',
		latitude: 52.528,
		longitude: 13.41,
	}),
	eberswalder: stop({
		id: 'eberswalder',
		name: 'U Eberswalder Str.',
		latitude: 52.541,
		longitude: 13.412,
	}),
	deutscheOper: stop({
		id: 'oper',
		name: 'U Deutsche Oper',
		latitude: 52.511,
		longitude: 13.309,
	}),
	sophieCharlotte: stop({
		id: 'scp',
		name: 'U Sophie-Charlotte-Platz',
		latitude: 52.51,
		longitude: 13.295,
	}),
	ruhleben: stop({
		id: 'ruhleben',
		name: 'U Ruhleben',
		latitude: 52.525,
		longitude: 13.241,
	}),
};

const WESTBOUND = [
	STOPS.pankow,
	STOPS.eberswalder,
	STOPS.senefelder,
	STOPS.rosaLuxemburg,
	STOPS.deutscheOper,
	STOPS.sophieCharlotte,
	STOPS.ruhleben,
];
const EASTBOUND = [...WESTBOUND].reverse();

const LEG = { line: 'U2', from: 'senefelder', to: 'scp' };
const WINDOW_START = new Date('2026-10-08T15:00:00Z');

test('passes a normal timetable with trains in both directions', async () => {
	const report = await checkLeg({
		api: fakeApi([
			...everyMinutes({
				interval: 5,
				total: 12,
				create: (minute) =>
					service({
						tripId: `west-${minute}`,
						minute,
						direction: 'Ruhleben',
						route: WESTBOUND,
					}),
			}),
			...everyMinutes({
				interval: 5,
				total: 12,
				create: (minute) =>
					service({
						tripId: `east-${minute}`,
						minute,
						direction: 'Pankow',
						route: EASTBOUND,
					}),
			}),
		]),
		leg: LEG,
		windowStart: WINDOW_START,
		windowMinutes: 60,
	});

	assert.equal(report.affected, false);
	assert.equal(report.planned, 12);
	assert.equal(report.usable, 12);
	assert.equal(report.from, 'U Senefelderplatz');
	assert.equal(report.to, 'U Sophie-Charlotte-Platz');
});

test('flags trains that are scheduled to end before the destination', async () => {
	const report = await checkLeg({
		api: fakeApi(
			everyMinutes({
				interval: 5,
				total: 12,
				create: (minute) =>
					service({
						tripId: `west-${minute}`,
						minute,
						direction: 'Deutsche Oper',
						route: WESTBOUND.slice(
							0,
							WESTBOUND.indexOf(STOPS.deutscheOper) + 1,
						),
					}),
			}),
		),
		leg: LEG,
		windowStart: WINDOW_START,
		windowMinutes: 60,
	});

	assert.equal(report.affected, true);
	assert.equal(report.usable, 0);
	assert.equal(report.endsEarly, 12);
	assert.deepEqual(report.endStops, ['U Deutsche Oper']);
});

test('flags trains whose remaining stops were cancelled in real time', async () => {
	const report = await checkLeg({
		api: fakeApi(
			everyMinutes({
				interval: 5,
				total: 12,
				create: (minute) =>
					service({
						tripId: `west-${minute}`,
						minute,
						direction: 'Ruhleben',
						route: WESTBOUND,
						cancelledFrom: 'scp',
					}),
			}),
		),
		leg: LEG,
		windowStart: WINDOW_START,
		windowMinutes: 60,
	});

	assert.equal(report.affected, true);
	assert.equal(report.endsEarly, 12);
	assert.deepEqual(report.endStops, ['U Deutsche Oper']);
});

test('ignores a single cancellation on a frequent line', async () => {
	const report = await checkLeg({
		api: fakeApi(
			everyMinutes({
				interval: 5,
				total: 12,
				create: (minute) =>
					service({
						tripId: `west-${minute}`,
						minute,
						direction: 'Ruhleben',
						route: WESTBOUND,
						cancelled: minute === 20,
					}),
			}),
		),
		leg: LEG,
		windowStart: WINDOW_START,
		windowMinutes: 60,
	});

	assert.equal(report.cancelled, 1);
	assert.equal(report.maxGapMinutes, 10);
	assert.equal(report.affected, false);
});

test('flags a long gap caused by cancellations and delays', async () => {
	const report = await checkLeg({
		api: fakeApi(
			everyMinutes({
				interval: 5,
				total: 12,
				create: (minute) =>
					service({
						tripId: `west-${minute}`,
						minute,
						direction: 'Ruhleben',
						route: WESTBOUND,
						cancelled: minute >= 10 && minute <= 25,
						delayMinutes: minute === 30 ? 5 : 0,
					}),
			}),
		),
		leg: LEG,
		windowStart: WINDOW_START,
		windowMinutes: 60,
	});

	assert.equal(report.affected, true);
	assert.equal(report.maxGapMinutes, 30);
	assert.equal(report.plannedMaxGapMinutes, 5);
});

test('flags a leg with no departures at all', async () => {
	const report = await checkLeg({
		api: fakeApi([]),
		leg: LEG,
		windowStart: WINDOW_START,
		windowMinutes: 60,
	});

	assert.equal(report.affected, true);
	assert.equal(report.planned, 0);
});

test('keeps disruption notices but drops elevator outages', async () => {
	const report = await checkLeg({
		api: fakeApi(
			everyMinutes({
				interval: 5,
				total: 12,
				create: (minute) =>
					service({
						tripId: `west-${minute}`,
						minute,
						direction: 'Ruhleben',
						route: WESTBOUND,
						remarks: [
							{
								type: 'warning',
								summary: 'Construction',
								text: 'U2 ends at Deutsche Oper',
							},
							{
								type: 'warning',
								summary: 'Elevator out of service',
								text: 'Senefelderplatz',
							},
							{ type: 'hint', text: 'Bicycle conveyance' },
						],
					}),
			}),
		),
		leg: LEG,
		windowStart: WINDOW_START,
		windowMinutes: 60,
	});

	assert.deepEqual(report.warnings, ['Construction: U2 ends at Deutsche Oper']);
});

test('falls back to the direction name when a trip cannot be fetched', async () => {
	const services = everyMinutes({
		interval: 5,
		total: 12,
		create: (minute) =>
			service({
				tripId: `west-${minute}`,
				minute,
				direction: 'Ruhleben',
				route: WESTBOUND,
			}),
	});
	const api = fakeApi(services);
	const trip = api.trip;
	api.trip = (tripId) =>
		tripId === 'west-10' ? Promise.reject(new Error('404')) : trip(tripId);

	const report = await checkLeg({
		api,
		leg: LEG,
		windowStart: WINDOW_START,
		windowMinutes: 60,
	});

	assert.equal(report.planned, 12);
	assert.equal(report.usable, 12);
});

interface Service {
	departure: Departure;
	trip: Trip;
}

function fakeApi(services: Service[]): TransitApi {
	return {
		stop: async (stopId) => {
			const found = Object.values(STOPS).find(
				(candidate) => candidate.id === stopId,
			);
			if (!found) throw new Error(`Unknown stop ${stopId}`);
			return found;
		},
		departures: async () => services.map(({ departure }) => departure),
		trip: async (tripId) => {
			const found = services.find(({ trip }) => trip.id === tripId);
			if (!found) throw new Error(`Unknown trip ${tripId}`);
			return found.trip;
		},
	};
}

function service({
	tripId,
	minute,
	direction,
	route,
	...options
}: {
	tripId: string;
	minute: number;
	direction: string;
	route: Stop[];
	cancelled?: boolean;
	cancelledFrom?: string;
	delayMinutes?: number;
	remarks?: Departure['remarks'];
}): Service {
	const plannedWhen = new Date(WINDOW_START.getTime() + minute * 60_000);
	const when = new Date(
		plannedWhen.getTime() + (options.delayMinutes ?? 0) * 60_000,
	);
	const cancelledIndex = options.cancelledFrom
		? route.findIndex((candidate) => candidate.id === options.cancelledFrom)
		: -1;
	const fromIndex = route.findIndex((candidate) => candidate.id === LEG.from);

	return {
		departure: {
			tripId,
			stop: STOPS.senefelder,
			when: options.cancelled ? null : when.toISOString(),
			plannedWhen: plannedWhen.toISOString(),
			delay: (options.delayMinutes ?? 0) * 60,
			direction,
			cancelled: options.cancelled,
			line: { name: 'U2' },
			remarks: options.remarks,
		},
		trip: {
			id: tripId,
			cancelled: options.cancelled,
			stopovers: route.map((routeStop, index) => ({
				stop: routeStop,
				plannedDeparture: new Date(
					plannedWhen.getTime() + (index - fromIndex) * 2 * 60_000,
				).toISOString(),
				cancelled: cancelledIndex !== -1 && index >= cancelledIndex,
			})),
		},
	};
}

function everyMinutes({
	interval,
	total,
	create,
}: {
	interval: number;
	total: number;
	create: (minute: number) => Service;
}): Service[] {
	return Array.from({ length: total }, (_, index) => create(index * interval));
}

function stop({
	id,
	name,
	latitude,
	longitude,
}: {
	id: string;
	name: string;
	latitude: number;
	longitude: number;
}): Stop {
	return { id, name, location: { latitude, longitude } };
}
