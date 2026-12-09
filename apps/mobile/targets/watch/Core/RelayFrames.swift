import Foundation

/// One frame of a relay call's stream (SPEC.md §5.10): 1 byte of type, 4 bytes of payload length
/// (unsigned, big-endian), then the payload.
public struct RelayFrame: Equatable {
  public enum Kind: UInt8 {
    /// PCM16 little-endian, mono, 16 kHz: the voice, to play in order.
    case audio = 0x01
    /// UTF-8 JSON: one GPT-Live session event.
    case session = 0x02
    /// UTF-8 JSON: a gateway hub event (`call`, `tool`, `notice`).
    case hub = 0x03
    /// No payload: drop the voice not played yet (the user interrupted).
    case flush = 0x04
    /// No payload: nothing else was sent for 5 seconds.
    case keepalive = 0x05
  }

  public let type: UInt8
  public let payload: Data

  public init(type: UInt8, payload: Data) {
    self.type = type
    self.payload = payload
  }

  /// Nil for a type this build does not know; the stream goes on past it.
  public var kind: Kind? { Kind(rawValue: type) }

  /// A session or hub frame's JSON object.
  public var json: [String: Any]? {
    (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any]
  }
}

/// Reads frames as the stream's bytes arrive, in whatever pieces they come.
public struct RelayFrameParser {
  /// A length past this is not a frame of this stream: the call is treated as broken.
  public static let maxPayload = 4 * 1024 * 1024

  public struct Malformed: Error {}

  private var buffer = Data()

  public init() {}

  public mutating func push(_ data: Data) throws -> [RelayFrame] {
    buffer.append(data)
    var frames: [RelayFrame] = []
    var offset = buffer.startIndex
    while buffer.endIndex - offset >= 5 {
      let type = buffer[offset]
      let length = RelayFrameParser.length(buffer[(offset + 1)..<(offset + 5)])
      // Compared before it becomes an Int: on a 32-bit watch (arm64_32) a length with the top bit
      // set would turn negative, pass this check and crash the app.
      guard length <= UInt32(RelayFrameParser.maxPayload) else { throw Malformed() }
      let size = Int(length)
      guard buffer.endIndex - offset - 5 >= size else { break }
      let start = offset + 5
      frames.append(RelayFrame(type: type, payload: Data(buffer[start..<start + size])))
      offset = start + size
    }
    buffer = Data(buffer[offset...])
    return frames
  }

  /// The payload length: four bytes, unsigned, big-endian.
  static func length(_ bytes: Data) -> UInt32 {
    bytes.reduce(0) { $0 << 8 | UInt32($1) }
  }

  /// Encodes a frame, for tests and the stub.
  public static func encode(_ frame: RelayFrame) -> Data {
    var out = Data([frame.type])
    let length = UInt32(frame.payload.count)
    out.append(contentsOf: [UInt8(length >> 24), UInt8(length >> 16 & 0xff), UInt8(length >> 8 & 0xff), UInt8(length & 0xff)])
    out.append(frame.payload)
    return out
  }
}
