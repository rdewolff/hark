import Foundation
import Security

/// The relay's own copy of the pairing. JavaScript keeps the app's copy in expo-secure-store, but the
/// relay runs without JavaScript and often with the phone locked, so it keeps one it can read
/// after the first unlock. It stays on this device: it is not in backups and does not move to a
/// new phone. JavaScript writes it, so the relay has nothing to answer with until Hark has been
/// opened once with a build that has the relay.
enum PairingKeychain {
  private static let service = "dev.hark.voice.watch-relay"
  private static let account = "pairing"

  static func load() -> RelayEngine.Pairing? {
    var query = base()
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
      let data = item as? Data,
      let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: String],
      let baseUrl = json["baseUrl"], let token = json["token"], let pairingId = json["pairingId"]
    else { return nil }
    return RelayEngine.Pairing(baseUrl: baseUrl, token: token, pairingId: pairingId)
  }

  @discardableResult
  static func save(_ pairing: RelayEngine.Pairing?) -> Bool {
    SecItemDelete(base() as CFDictionary)
    guard let pairing else { return true }
    guard
      let data = try? JSONSerialization.data(withJSONObject: [
        "baseUrl": pairing.baseUrl, "token": pairing.token, "pairingId": pairing.pairingId,
      ])
    else { return false }
    var item = base()
    item[kSecValueData as String] = data
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
  }

  private static func base() -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }
}
