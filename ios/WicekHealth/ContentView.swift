import SwiftUI

struct ContentView: View {
    let sync: HealthSync

    @AppStorage("endpoint") private var endpoint = ""
    @State private var publicKey: String?
    @State private var keyError: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Endpoint") {
                    TextField("https://…/hooks/upload/health", text: $endpoint)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }

                Section {
                    if let publicKey {
                        Text(publicKey)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                        Button("Copy public key") {
                            UIPasteboard.general.string = publicKey
                        }
                    } else if let keyError {
                        Text(keyError).foregroundStyle(.red)
                    }
                } header: {
                    Text("Device key")
                } footer: {
                    Text("Add this public key to the health reader's upload.deviceKeys in the wicek values. The private key never leaves the Secure Enclave.")
                }

                Section {
                    Button("Allow Health access") {
                        Task { await sync.requestAuthorization() }
                    }
                    Button("Sync now") {
                        Task { await sync.sync(force: true) }
                    }
                    .disabled(sync.isSyncing)
                } footer: {
                    status
                }
            }
            .navigationTitle("Wicek Health")
            .task { loadKey() }
        }
    }

    @ViewBuilder
    private var status: some View {
        if sync.isSyncing {
            Text("Syncing…")
        } else if let lastError = sync.lastError {
            Text(lastError).foregroundStyle(.red)
        } else if let lastSync = sync.lastSync {
            Text("Last upload \(lastSync, style: .relative) ago (\(sync.lastUploadBytes.formatted(.byteCount(style: .file)))).")
        }
    }

    private func loadKey() {
        do {
            publicKey = try DeviceKey.loadOrCreate().publicKeyBase64
        } catch {
            keyError = error.localizedDescription
        }
    }
}
