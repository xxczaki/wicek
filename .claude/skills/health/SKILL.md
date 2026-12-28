---
name: health
description: The user's Apple Health data from their iPhone – sleep, activity, heart, workouts, weight, nutrition, symptoms. Use for any health or fitness question, and to compare health with other data such as the calendar.
---

# Apple Health

The user's iPhone uploads a snapshot of the last `days` days to `/data/health.json`, at most once an hour. Each upload replaces the file. If it's missing, ask the user to open the Wicek app and tap **Sync now**.

The file is large, so query it with jq instead of reading it whole. Start with `jq '.daily | keys' /data/health.json`. Do totals and averages with jq, not by hand.

Dates are local to `timeZone`.

- `daily.<type>` – one entry per day: `unit`, `aggregation`, and `days` keyed by `YYYY-MM-DD`. Cumulative types (steps, energy, distance, nutrition) have `sum`, already deduplicated across iPhone and Watch. Others (heart rate, HRV, weight, SpO2) have `min`, `avg`, `max`
- `events[]` – raw category samples: `type`, `start`, `end`, `value`, `source`. For `sleepAnalysis`, `value` is 0 in bed, 1 asleep (unspecified), 2 awake, 3 core, 4 deep, 5 REM. Time asleep is 1, 3, 4, and 5 only – in bed overlaps them. Group a night by its wake-up date. For most symptoms, `value` is 0 present (no severity given), 1 not present, 2 mild, 3 moderate, 4 severe
- `workouts[]` – `activity`, `start`, `end`, `durationMinutes`, `activeEnergyKcal`, `distanceKm`
- `profile` – `dateOfBirth`, `biologicalSex`
- `generatedAt` – when the phone built it. Mention it if it's more than a day old

This is private. Don't put health data in memory, repos, or requests to other services.
