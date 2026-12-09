import Foundation

/// The watch's side of the iPhone's pairing. The iPhone's application context says whether it is
/// paired, the gateway's address and an id that changes with the pairing; the token is asked for
/// by message and kept in the watch's Keychain (`Vault`), so a direct request still works with the
/// iPhone away. The copy goes when the iPhone is unpaired or paired again.
@MainActor
public final class WatchPairing {
  public protocol Vault: AnyObject {
    func read() -> LinkCredentials?
    func write(_ credentials: LinkCredentials?)
  }

  /// Whether Hark on the iPhone is paired: nil until a context said.
  public private(set) var paired: Bool?
  /// The address and token for the requests the watch sends itself; nil until the token is here.
  public private(set) var pairing: LinkPairing?

  private let vault: Vault
  private let ask: () async throws -> LinkCredentials
  private var pairingId: String?
  private var asking = false

  public init(vault: Vault, ask: @escaping () async throws -> LinkCredentials) {
    self.vault = vault
    self.ask = ask
  }

  /// The iPhone is paired and its token is not here yet.
  public var needsToken: Bool { pairingId != nil && pairing == nil }

  /// The iPhone's context, at activation and whenever it changes. Returns whether anything changed.
  @discardableResult
  public func update(_ context: LinkContext) -> Bool {
    let before = (paired, pairingId, pairing)
    switch context {
    case .unpaired:
      paired = false
      pairingId = nil
      pairing = nil
      vault.write(nil)
    case .paired(_, let id):
      paired = true
      pairingId = id
      let kept = vault.read()
      if let kept, kept.pairingId == id {
        pairing = LinkPairing(baseUrl: kept.baseUrl, token: kept.token)
      } else {
        // Another pairing's token goes; this pairing's is asked for. A Keychain that cannot be
        // read yet (before the first unlock) is left alone.
        if kept != nil { vault.write(nil) }
        pairing = nil
      }
    }
    return before != (paired, pairingId, pairing)
  }

  /// Asks the iPhone for the token when this pairing's is not here; returns whether it came. When
  /// the iPhone cannot be reached it is asked again on the next call.
  public func fetchToken() async -> Bool {
    guard needsToken, !asking else { return false }
    asking = true
    defer { asking = false }
    // An answer for another pairing than the context's (it changed meanwhile) is not kept.
    guard let credentials = try? await ask(), credentials.pairingId == pairingId else { return false }
    vault.write(credentials)
    pairing = LinkPairing(baseUrl: credentials.baseUrl, token: credentials.token)
    return true
  }
}
