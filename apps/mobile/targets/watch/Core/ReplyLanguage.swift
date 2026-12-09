import Foundation
import NaturalLanguage

/// The language the watch says a reply in when the gateway sent no voice, which from 2027-01-06 is
/// every reply. NaturalLanguage, left to choose among every language it knows, takes a short reply
/// for another language ("OK." comes out Polish), so it chooses only among the user's languages.
public enum ReplyLanguage {
  /// One of `preferred` (the user's languages, most wanted first, as `Locale.preferredLanguages`
  /// gives them), or nil when there are none.
  public static func pick(_ text: String, preferred: [String]) -> String? {
    var candidates: [(language: NLLanguage, identifier: String)] = []
    for identifier in preferred {
      let language = naturalLanguage(identifier)
      if !candidates.contains(where: { $0.language == language }) {
        candidates.append((language, identifier))
      }
    }
    guard candidates.count > 1 else { return candidates.first?.identifier }
    let recognizer = NLLanguageRecognizer()
    recognizer.languageConstraints = candidates.map(\.language)
    recognizer.processString(text)
    let found = recognizer.dominantLanguage
    return (candidates.first { $0.language == found } ?? candidates[0]).identifier
  }

  /// NaturalLanguage names a language by its code, and Chinese by its script.
  static func naturalLanguage(_ identifier: String) -> NLLanguage {
    let language = Locale.Language(identifier: identifier)
    let code = language.languageCode?.identifier ?? identifier
    guard code == "zh" else { return NLLanguage(rawValue: code) }
    return language.script?.identifier == "Hant" ? .traditionalChinese : .simplifiedChinese
  }
}
