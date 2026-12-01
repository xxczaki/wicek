import SwiftUI

struct HealthSettingsView: View {
    let sync: HealthSync

    @AppStorage("endpoint") private var endpoint = ""
    @FocusState private var isEndpointFocused: Bool
    @State private var publicKey: String?
    @State private var keyError: String?
    @State private var isKeyCopied = false

    var body: some View {
        Form {
            Section {
                HStack {
                    TextField("https://…/hooks/upload/health", text: $endpoint)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .focused($isEndpointFocused)
                    PasteButton(payloadType: String.self) { values in
                        if let value = values.first {
                            endpoint = value
                        }
                    }
                    .labelStyle(.iconOnly)
                    .buttonBorderShape(.capsule)
                }
            } header: {
                Text("Endpoint")
            } footer: {
                if !endpoint.isEmpty && HealthSync.endpointURL(from: endpoint) == nil {
                    Text("Enter a full https:// URL.").foregroundStyle(.red)
                }
            }

            Section {
                if let publicKey {
                    Text(publicKey)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                    Button {
                        copy(publicKey)
                    } label: {
                        Label {
                            Text(isKeyCopied ? "Copied" : "Copy public key")
                        } icon: {
                            Image(systemName: isKeyCopied ? "checkmark" : "doc.on.doc")
                                .imageScale(.small)
                                .contentTransition(.symbolEffect(.replace))
                        }
                    }
                    .sensoryFeedback(.success, trigger: isKeyCopied) { _, copied in copied }
                } else if let keyError {
                    Text(keyError).foregroundStyle(.red)
                }
            } header: {
                Text("Device key")
            } footer: {
                Text("Add this public key to the health reader's `upload.deviceKeys` in the wicek values. The private key never leaves the Secure Enclave.")
            }

            Section {
                if sync.hasRequestedAuthorization {
                    LabeledContent("Health access") {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(.green)
                    }
                } else {
                    Button("Allow Health access") {
                        Task { await sync.requestAuthorization() }
                    }
                }
            } footer: {
                if sync.hasRequestedAuthorization {
                    Text("To change what's shared, go to Settings → Health → Data Access & Devices → Wicek.")
                }
            }

            Section("Sync") {
                status
                Button("Sync now") {
                    isEndpointFocused = false
                    Task { await sync.sync(force: true) }
                }
                .disabled(sync.isSyncing)
            }
        }
        .navigationTitle("Health")
        .scrollDismissesKeyboard(.immediately)
        .task {
            loadKey()
            await sync.refreshAuthorizationStatus()
        }
        .onChange(of: endpoint) { _, value in
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed != value {
                endpoint = trimmed
            }
            sync.clearError()
        }
    }

    @ViewBuilder
    private var status: some View {
        if sync.isSyncing {
            LabeledContent("Uploading") {
                ProgressView()
            }
        } else if let lastError = sync.lastError {
            Label {
                Text(lastError)
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill")
                    .imageScale(.small)
            }
            .foregroundStyle(.red)
        } else if let lastSync = sync.lastSync {
            LabeledContent("Last upload") {
                Text("\(lastSync, style: .relative) ago · \(sync.lastUploadBytes.formatted(.byteCount(style: .file)))")
                    .monospacedDigit()
            }
        } else {
            LabeledContent("Last upload", value: "Never")
        }
    }

    private func copy(_ value: String) {
        UIPasteboard.general.string = value
        withAnimation { isKeyCopied = true }
        Task {
            try? await Task.sleep(for: .seconds(2))
            withAnimation { isKeyCopied = false }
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
