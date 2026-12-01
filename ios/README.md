# Wicek (iOS)

The Wicek iPhone app. For now it sends an Apple Health snapshot to Wicek's health reader.

- Reads every HealthKit type it can (`HealthTypes.swift`): daily summaries for quantities, raw events for categories like sleep, workouts, plus birth date and sex
- Builds one JSON snapshot of the last 90 days and uploads the whole thing, at most hourly in the background and on demand
- Wicek forwards the upload untouched to the health reader, which keeps only the latest one in its scratch space. The main agent never sees it
- Each request carries a JWT signed by a P-256 key in the Secure Enclave: 60 second lifetime, single use, bound to the request body. The private key never leaves the phone, and there's no shared secret

## Setup

1. Open `WicekHealth.xcodeproj` in Xcode, pick your iPhone, and run. Signing is automatic (team `34P8Q35U2Y`)
2. In the app, set the endpoint to `https://<funnel host>/hooks/upload/health` and tap **Allow Health access**, then **Turn On All**
3. Copy the device public key and add the reader below to homelab `apps/wicek/` values
4. After ArgoCD syncs, tap **Sync now**

To revoke a phone, remove its key from `upload.deviceKeys`.

## Reader values

```yaml
readers:
  - name: health
    description: The user's Apple Health data – sleep, activity, heart, workouts, weight, nutrition, symptoms
    hosts: []
    upload:
      deviceKeys:
        - <public key from the app>
    prompt: |
      ## Apple Health snapshot

      The iPhone uploads the last `days` days of Apple Health data. Dates are local to `timeZone`.

      - `daily.<type>` – one entry per day: `unit`, `aggregation`, and `days` keyed by `YYYY-MM-DD`. Cumulative types (steps, energy, distance, nutrition) have `sum`, already deduplicated across iPhone and Watch. Others (heart rate, HRV, weight, SpO2) have `min`, `avg`, `max`
      - `events[]` – raw category samples: `type`, `start`, `end`, `value`, `source`. For `sleepAnalysis`, `value` is 0 in bed, 1 asleep (unspecified), 2 awake, 3 core, 4 deep, 5 REM. Time asleep is 1, 3, 4, and 5 only – in bed overlaps them. Group a night by its wake-up date. For most symptoms, `value` is 0 present (no severity given), 1 not present, 2 mild, 3 moderate, 4 severe
      - `workouts[]` – `activity`, `start`, `end`, `durationMinutes`, `activeEnergyKcal`, `distanceKm`
      - `profile` – `dateOfBirth`, `biologicalSex`
      - `generatedAt` – when the phone built it. Mention it if it's more than a day old

      Query with jq, e.g. `jq '.daily.stepCount.days' ~/upload.json`.
```
