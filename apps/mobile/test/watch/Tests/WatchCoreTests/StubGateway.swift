import Foundation

@testable import WatchCore

/// test/watch/stub-gateway.mjs, started for one test on a free port (Node must be on PATH).
final class StubGateway {
  static let token = "test-token"
  let baseUrl: URL
  private let process = Process()

  init() throws {
    let stub = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appending(path: "stub-gateway.mjs")
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.arguments = ["node", stub.path, "--port", "0", "--token", StubGateway.token]
    let output = Pipe()
    process.standardOutput = output
    try process.run()
    var line = Data()
    while !line.contains(UInt8(ascii: "\n")) {
      let chunk = output.fileHandleForReading.availableData
      if chunk.isEmpty { break }
      line.append(chunk)
    }
    let text = String(decoding: line, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    guard text.hasPrefix("listening "), let url = URL(string: String(text.dropFirst(10))) else {
      process.terminate()
      throw CocoaError(.fileReadUnknown)
    }
    baseUrl = url
  }

  deinit {
    process.terminate()
  }

  var pairing: LinkPairing { LinkPairing(baseUrl: baseUrl.absoluteString, token: StubGateway.token) }

  func scenario(_ values: [String: Any]) async throws {
    var request = URLRequest(url: baseUrl.appending(path: "__stub/scenario"))
    request.httpMethod = "POST"
    request.httpBody = try JSONSerialization.data(withJSONObject: values)
    _ = try await URLSession.shared.data(for: request)
  }

  func log() async throws -> [[String: Any]] {
    let (data, _) = try await URLSession.shared.data(from: baseUrl.appending(path: "__stub/log"))
    return try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
  }

  func calls() async throws -> [[String: Any]] {
    let (data, _) = try await URLSession.shared.data(from: baseUrl.appending(path: "__stub/calls"))
    return try JSONSerialization.jsonObject(with: data) as? [[String: Any]] ?? []
  }
}
