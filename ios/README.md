# Wicek (iOS)

The Wicek iPhone app. For now it sends an Apple Health snapshot to Wicek.

- Reads every HealthKit type it can (`HealthTypes.swift`): daily summaries for quantities, raw events for categories like sleep, workouts, plus birth date and sex
- Builds one JSON snapshot of the last 90 days and uploads the whole thing, at most hourly in the background and on demand
- Wicek checks the signature and keeps only the latest snapshot, in `/data/health.json`. The agent reads it with the `health` skill
- Each request carries a JWT signed by a P-256 key in the Secure Enclave: 60 second lifetime, single use, bound to the request body. The private key never leaves the phone, and there's no shared secret

## Setup

1. Open `WicekHealth.xcodeproj` in Xcode, pick your iPhone, and run. Signing is automatic (team `34P8Q35U2Y`)
2. In the app, set the endpoint to `https://<funnel host>/hooks/upload/health` and tap **Allow Health access**, then **Turn On All**
3. Copy the device public key and add it to `webhooks.healthDeviceKeys` in the homelab `apps/wicek/` values
4. After ArgoCD syncs, tap **Sync now**

To revoke a phone, remove its key from `webhooks.healthDeviceKeys`.
