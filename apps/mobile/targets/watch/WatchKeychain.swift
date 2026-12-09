import Foundation
import Security

/// The watch's copy of the iPhone's pairing and its token (see `WatchPairing`): in the Keychain,
/// readable after the first unlock, on this watch only and not in backups.
final class WatchKeychain: WatchPairing.Vault {
  private let base: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: "dev.hark.voice.watch",
    kSecAttrAccount as String: "pairing",
  ]

  func read() -> LinkCredentials? {
    var query = base
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
      let data = item as? Data,
      let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: String],
      let pairingId = json["pairingId"], let baseUrl = json["baseUrl"], let token = json["token"]
    else { return nil }
    return LinkCredentials(pairingId: pairingId, baseUrl: baseUrl, token: token)
  }

  func write(_ credentials: LinkCredentials?) {
    SecItemDelete(base as CFDictionary)
    guard let credentials,
      let data = try? JSONSerialization.data(withJSONObject: [
        "pairingId": credentials.pairingId, "baseUrl": credentials.baseUrl,
        "token": credentials.token,
      ])
    else { return }
    var item = base
    item[kSecValueData as String] = data
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    SecItemAdd(item as CFDictionary, nil)
  }
}
