import Foundation

/// The address and token the watch reaches the gateway with by itself: the iPhone's pairing, its
/// token asked for by message (see `WatchPairing`).
public struct LinkPairing: Equatable {
  public var baseUrl: String
  public var token: String

  public init(baseUrl: String, token: String) {
    self.baseUrl = baseUrl
    self.token = token
  }
}

/// A gateway answer as it arrived, directly or through the iPhone.
public struct GatewayAnswer: Equatable {
  /// 0 when no answer came; `body` then holds a `network` error.
  public let status: Int
  public let body: Data
  /// No answer came and the request provably never reached the gateway (no connection was made),
  /// so sending it another way cannot run it twice.
  public let neverSent: Bool

  public init(status: Int, body: Data, neverSent: Bool = false) {
    self.status = status
    self.body = body
    self.neverSent = neverSent
  }

  public static func unreachable(_ reason: String, neverSent: Bool) -> GatewayAnswer {
    GatewayAnswer(
      status: 0, body: WatchLink.networkError(reason, neverSent: neverSent), neverSent: neverSent)
  }

  /// The decoded value of a successful answer, or the problem it reports.
  public func decode<T: Decodable>(_ type: T.Type) throws -> T {
    try check()
    do {
      return try JSONDecoder().decode(type, from: body)
    } catch {
      throw Problem.gateway(
        GatewayError(code: "internal", message: "The gateway's answer could not be read.", status: status))
    }
  }

  /// Throws the problem a failed answer reports.
  public func check() throws {
    guard !(200..<300).contains(status) else { return }
    if let failure = try? JSONDecoder().decode(ErrorBody.self, from: body) {
      throw Problem.gateway(
        GatewayError(
          code: failure.error.code, message: failure.error.message, status: status,
          neverSent: failure.error.neverSent ?? false))
    }
    throw Problem.gateway(
      GatewayError(code: "internal", message: "The gateway answered \(status).", status: status))
  }
}

/// The gateway over HTTPS, straight from the watch. watchOS lets every app use HTTP and HTTPS
/// through URLSession, and nothing lower (TN3135), which is why the whole contract is plain
/// requests.
public final class GatewayClient {
  public let baseUrl: URL
  let token: String
  let session: URLSession

  public init?(pairing: LinkPairing, session: URLSession = GatewayClient.session) {
    guard let url = URL(string: pairing.baseUrl), url.scheme != nil else { return nil }
    self.baseUrl = url
    self.token = pairing.token
    self.session = session
  }

  /// No cache and no cookies: answers hold transcripts and thread titles.
  public static let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.waitsForConnectivity = false
    return URLSession(configuration: configuration)
  }()

  public static let userAgent: String = {
    let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
    return "HarkWatch/\(build)"
  }()

  /// `GET /v1/health` (no token): whether this address answers from here at all, and who runs it.
  public static func health(_ baseUrl: URL, timeout: TimeInterval, session: URLSession = GatewayClient.session)
    async -> Health?
  {
    var request = URLRequest(url: baseUrl.appending(path: "v1/health"), timeoutInterval: timeout)
    request.setValue(userAgent, forHTTPHeaderField: "user-agent")
    guard let (data, response) = try? await session.data(for: request),
      (response as? HTTPURLResponse)?.statusCode == 200,
      let health = try? JSONDecoder().decode(Health.self, from: data), health.ok
    else { return nil }
    return health
  }

  public func state() async -> GatewayAnswer {
    await send("GET", "v1/state", timeout: 15)
  }

  public func clearInbox() async -> GatewayAnswer {
    await send("DELETE", "v1/inbox", timeout: 15)
  }

  /// A turn can take about 40 seconds at the gateway. `answers` is the `turnId` of the reply the
  /// user last saw or heard (see `LinkRequest.answers`).
  public func turn(text: String, speak: Bool, answers: String? = nil) async -> GatewayAnswer {
    var json: [String: Any] = ["text": text, "speak": speak]
    if let answers { json["answers"] = answers }
    let body = try? JSONSerialization.data(withJSONObject: json)
    return await send("POST", "v1/turns", body: body, contentType: "application/json", timeout: 75)
  }

  public func turn(recording: Data, mime: String, speak: Bool, answers: String? = nil) async
    -> GatewayAnswer
  {
    var query: [URLQueryItem] = []
    if !speak { query.append(URLQueryItem(name: "speak", value: "0")) }
    if let answers { query.append(URLQueryItem(name: "answers", value: answers)) }
    return await send(
      "POST", "v1/turns", query: query, body: recording, contentType: mime, timeout: 75)
  }

  public func send(
    _ method: String, _ path: String, query: [URLQueryItem] = [], body: Data? = nil,
    contentType: String? = nil, headers: [String: String] = [:], timeout: TimeInterval
  ) async -> GatewayAnswer {
    guard let request = makeRequest(
      method, path, query: query, body: body, contentType: contentType, headers: headers,
      timeout: timeout)
    else { return .unreachable("The gateway address is not valid.", neverSent: true) }
    do {
      let (data, response) = try await session.data(for: request)
      guard let http = response as? HTTPURLResponse else {
        return .unreachable("No answer from the gateway.", neverSent: false)
      }
      return GatewayAnswer(status: http.statusCode, body: data)
    } catch {
      return .unreachable(error.localizedDescription, neverSent: WatchLink.neverSent(error))
    }
  }

  public func makeRequest(
    _ method: String, _ path: String, query: [URLQueryItem] = [], body: Data? = nil,
    contentType: String? = nil, headers: [String: String] = [:], timeout: TimeInterval
  ) -> URLRequest? {
    var components = URLComponents(url: baseUrl.appending(path: path), resolvingAgainstBaseURL: false)
    if !query.isEmpty { components?.queryItems = query }
    guard let url = components?.url else { return nil }
    var request = URLRequest(url: url, timeoutInterval: timeout)
    request.httpMethod = method
    request.httpBody = body
    request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
    request.setValue(GatewayClient.userAgent, forHTTPHeaderField: "user-agent")
    if let contentType { request.setValue(contentType, forHTTPHeaderField: "content-type") }
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    return request
  }
}
