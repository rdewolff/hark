import AVFAudio
import Foundation
import os

private let log = Logger(subsystem: "dev.hark.voice.watch", category: "call")

/// The live call's sound on the watch. The microphone is converted to PCM16 mono 16 kHz and handed
/// over in chunks of about 100 ms; the voice is queued on a player node. Voice processing (echo
/// cancellation) is turned on where the watch allows it, since the speaker sits next to the
/// microphone; where it does not, `LiveCall` holds the microphone while the voice plays.
///
/// An active `.playAndRecord` session and the `audio` background mode keep the call going with
/// the wrist lowered.
@MainActor
final class CallAudioEngine: CallAudio {
  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private let voice = AVAudioFormat(
    commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
  private var onChunk: ((Data) -> Void)?
  private var pending = Data()
  /// Buffers scheduled and not yet played; a flush starts a new generation, so the completions of
  /// dropped buffers are not counted twice.
  private var scheduled = 0
  private var generation = 0
  private(set) var echoCancelled = false

  var isPlaying: Bool { scheduled > 0 }

  func start(onChunk: @escaping (Data) -> Void) throws {
    self.onChunk = onChunk
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playAndRecord, mode: .voiceChat)
    try session.setActive(true)
    let input = engine.inputNode
    do {
      try input.setVoiceProcessingEnabled(true)
      echoCancelled = true
    } catch {
      log.info("No voice processing: the microphone is held while the voice plays")
      echoCancelled = false
    }
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: voice)
    let format = input.outputFormat(forBus: 0)
    let wire = AVAudioFormat(
      commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
    guard format.sampleRate > 0, format.channelCount > 0,
      let converter = AVAudioConverter(from: format, to: wire)
    else { throw Problem.microphoneDenied }
    input.installTap(onBus: 0, bufferSize: 1_024, format: format) { [weak self] buffer, _ in
      // The audio thread: convert here, hand over on the main thread.
      guard let pcm = CallAudioEngine.convert(buffer, with: converter, to: wire) else { return }
      DispatchQueue.main.async { self?.collect(pcm) }
    }
    engine.prepare()
    try engine.start()
    player.play()
  }

  func stop() {
    // Never started, or stopped already: a call hung up while it connected opens no microphone,
    // not even to close it.
    guard onChunk != nil else { return }
    engine.inputNode.removeTap(onBus: 0)
    generation += 1
    scheduled = 0
    player.stop()
    engine.stop()
    pending = Data()
    onChunk = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }

  func play(_ pcm: Data) {
    let frames = pcm.count / 2
    guard frames > 0,
      let buffer = AVAudioPCMBuffer(pcmFormat: voice, frameCapacity: AVAudioFrameCount(frames)),
      let out = buffer.floatChannelData?[0]
    else { return }
    buffer.frameLength = AVAudioFrameCount(frames)
    pcm.withUnsafeBytes { raw in
      let samples = raw.bindMemory(to: Int16.self)
      for index in 0..<frames { out[index] = Float(Int16(littleEndian: samples[index])) / 32_768 }
    }
    scheduled += 1
    let current = generation
    player.scheduleBuffer(buffer) { [weak self] in
      DispatchQueue.main.async {
        guard let self, self.generation == current else { return }
        self.scheduled -= 1
      }
    }
  }

  func flush() {
    generation += 1
    scheduled = 0
    player.stop()
    player.play()
  }

  private func collect(_ pcm: Data) {
    pending.append(pcm)
    // 100 ms of 16 kHz PCM16.
    while pending.count >= 3_200 {
      onChunk?(pending.prefix(3_200))
      pending.removeFirst(3_200)
    }
  }

  nonisolated private static func convert(
    _ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter, to format: AVAudioFormat
  ) -> Data? {
    let ratio = format.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
    var fed = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if fed {
        status.pointee = .noDataNow
        return nil
      }
      fed = true
      status.pointee = .haveData
      return buffer
    }
    guard error == nil, out.frameLength > 0, let samples = out.int16ChannelData else { return nil }
    return Data(bytes: samples[0], count: Int(out.frameLength) * 2)
  }
}

#if targetEnvironment(simulator)
  /// Simulator runs only (never in a device build), with `-HarkCallAudio silence`: a tenth of a
  /// second of silence goes up every tenth of a second and the voice is counted, not played, so a
  /// test keeps the Mac's microphone closed and its speakers quiet.
  @MainActor
  final class SilentCallAudio: CallAudio {
    private var timer: Timer?
    private(set) var played = 0
    let echoCancelled = true
    let isPlaying = false

    static var wanted: Bool { UserDefaults.standard.string(forKey: "HarkCallAudio") == "silence" }

    func start(onChunk: @escaping (Data) -> Void) throws {
      timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { _ in
        onChunk(Data(count: 3_200))
      }
    }

    func stop() {
      timer?.invalidate()
      timer = nil
    }

    func play(_ pcm: Data) { played += pcm.count }
    func flush() {}
  }
#endif
