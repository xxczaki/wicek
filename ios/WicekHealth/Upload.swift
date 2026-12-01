import Foundation

enum UploadError: LocalizedError {
    case status(Int)

    var errorDescription: String? {
        switch self {
        case .status(401): "The server rejected this device. Is its key in the health reader's upload.deviceKeys?"
        case .status(404): "The server has no health reader yet."
        case .status(let code): "Upload failed with HTTP \(code)."
        }
    }
}

struct Uploader {
    static let audience = "wicek-reader-health"

    let endpoint: URL
    let deviceKey: DeviceKey

    func send(_ body: Data) async throws {
        let token = try deviceKey.signedToken(audience: Self.audience, body: body)

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        let (_, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw UploadError.status(status) }
    }
}
