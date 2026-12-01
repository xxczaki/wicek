---
name: health
description: Query the user's Apple Health data (steps, active energy, heart rate, resting heart rate, HRV, weight, VO2 max, sleep stages, workouts) synced from their iPhone. Use for questions about sleep, activity, fitness, heart, or weight trends.
---

# Apple Health

The Wicek Health iPhone app uploads samples to `/hooks/health`. They land in `/data/health.db` (SQLite). Read it with `sqlite3 -readonly` only, and never write to it.

```
sqlite3 -readonly -json /data/health.db "SELECT ..."
```

## Schema

One table, `samples`:

- `uuid` – HealthKit sample UUID (primary key)
- `type` – `stepCount`, `activeEnergyBurned`, `heartRate`, `restingHeartRate`, `heartRateVariabilitySDNN`, `bodyMass`, `vo2Max`, `sleepAnalysis`, `workout`
- `start`, `end` – ISO 8601 in UTC. The user lives in Europe/Berlin, so shift before grouping by day. The container has no time zone data, so `'localtime'` means UTC. Use `date(start, '+1 hour')` in winter (CET) and `'+2 hours'` in summer (CEST, last Sunday of March to last Sunday of October)
- `value`, `unit` – quantities (`count`, `kcal`, `bpm`, `ms`, `kg`, `ml/kg/min`). For workouts: duration in seconds (`unit = 's'`)
- `label` – sleep stage (`inBed`, `awake`, `asleepCore`, `asleepDeep`, `asleepREM`, `asleepUnspecified`) or workout activity (`running`, `cycling`, …)
- `metadata` – JSON. Workouts: `activeEnergyKcal`, `distanceMeters`
- `source` – the app or device that recorded it (iPhone, Apple Watch, a third-party app)

## Gotchas

- Steps and active energy come from both the iPhone and the Watch, and the samples overlap. Summing all sources double counts. Prefer the Watch (`source` containing "Watch") for days it was worn, or report per source
- Sleep: count only `asleep*` stages for time asleep. `inBed` overlaps them. A night spans two dates – group by the wake-up date
- History starts 90 days before the app was first set up. The newest data can be a few hours old: iOS syncs in the background roughly hourly, and only while the phone is unlocked
- Check freshness with `SELECT type, max(end) FROM samples GROUP BY type` before saying data is missing
