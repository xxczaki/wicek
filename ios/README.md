# Wicek Health

A small iPhone app that uploads Apple Health samples to Wicek's `/hooks/health` endpoint.

- Reads a fixed list of metrics (`HealthMetrics.swift`), read-only, starting 90 days back
- Sends only what changed since the last sync (`HKAnchoredObjectQuery`), including deletions
- Syncs when opened and when iOS wakes it for new data (background delivery, roughly hourly)
- Each request carries a JWT signed by a P-256 key in the Secure Enclave: 60 second lifetime, single use, bound to the request body. The private key never leaves the phone, and there's no shared secret

## Setup

1. Open `WicekHealth.xcodeproj` in Xcode, pick your iPhone, and run. Signing is automatic (team `34P8Q35U2Y`)
2. In the app, set the endpoint to `https://<funnel host>/hooks/health` and tap **Allow Health access**
3. Copy the device public key and add it to `health.deviceKeys` in homelab `apps/wicek/` values
4. After ArgoCD syncs, tap **Sync now**

To revoke a phone, remove its key from `health.deviceKeys`.
