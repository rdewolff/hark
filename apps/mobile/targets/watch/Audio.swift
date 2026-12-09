import AVFAudio
import Foundation
import os

private let log = Logger(subsystem: "dev.hark.voice.watch", category: "audio")

/// One voice message: AAC in an MPEG-4 container, mono, 16 kHz, at most a minute, as the turns
/// contract asks. About 3 KB a second, so most messages fit in a single WatchConnectivity message.
@MainActor
final class Recorder: NSObject {
  static let limit: TimeInterval = 60
  static let mime = "audio/mp4"

  /// The recording reached the limit and stopped by itself.
  var onLimit: (() -> Void)?

  private var recorder: AVAudioRecorder?
  private let file = FileManager.default.temporaryDirectory.appending(path: "hark-message.m4a")
  #if targetEnvironment(simulator)
    /// Simulator runs only (never in a device build): `-HarkSampleRecording <path>` stands in for
    /// the microphone, so a test sends a known recording and the Mac's microphone stays closed.
    private let sample = UserDefaults.standard.string(forKey: "HarkSampleRecording")
    private var sampleStart: Date?
  #endif

  func permission() async -> Bool {
    #if targetEnvironment(simulator)
      if sample != nil { return true }
    #endif
    switch AVAudioApplication.shared.recordPermission {
    case .granted: return true
    case .denied: return false
    default: return await AVAudioApplication.requestRecordPermission()
    }
  }

  func start() throws {
    #if targetEnvironment(simulator)
      if sample != nil {
        sampleStart = Date()
        return
      }
    #endif
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.record, mode: .default)
    try session.setActive(true)
    let recorder = try AVAudioRecorder(
      url: file,
      settings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: 16_000,
        AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 24_000,
      ])
    recorder.delegate = self
    recorder.isMeteringEnabled = true
    guard recorder.record(forDuration: Recorder.limit) else {
      throw Problem.recordingFailed
    }
    self.recorder = recorder
  }

  /// 0 (silence) to 1, for the level animation.
  func level() -> Double {
    #if targetEnvironment(simulator)
      if let sampleStart {
        let t = Date().timeIntervalSince(sampleStart)
        return 0.35 + 0.3 * sin(t * 7) * sin(t * 1.3)
      }
    #endif
    guard let recorder else { return 0 }
    recorder.updateMeters()
    // -50 dB and below is silence; speech near the wrist sits around -20 dB.
    return max(0, min(1, Double(recorder.averagePower(forChannel: 0) + 50) / 40))
  }

  /// Ends the recording and returns it; the file is removed.
  func finish() -> Data? {
    #if targetEnvironment(simulator)
      if let sample, sampleStart != nil {
        sampleStart = nil
        return try? Data(contentsOf: URL(fileURLWithPath: sample))
      }
    #endif
    guard let recorder else { return nil }
    self.recorder = nil
    recorder.stop()
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    defer { try? FileManager.default.removeItem(at: file) }
    return try? Data(contentsOf: file)
  }

  func cancel() {
    #if targetEnvironment(simulator)
      sampleStart = nil
    #endif
    recorder?.stop()
    recorder?.deleteRecording()
    recorder = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
}

extension Recorder: AVAudioRecorderDelegate {
  nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
    Task { @MainActor in
      // Stopped by the time limit, not by `finish()` or `cancel()`, which clear `self.recorder` first.
      if self.recorder === recorder { self.onLimit?() }
    }
  }
}

/// Says the reply: the gateway's audio when it sent some, played by its content type (MP3 today,
/// perhaps WAV later), otherwise the watch's own voice. OpenAI retires its speech models on
/// 2027-01-06, after which the gateway sends no audio and the watch always speaks itself.
@MainActor
final class ReplyPlayer: NSObject {
  var onChange: ((Bool) -> Void)?
  private var player: AVAudioPlayer?
  /// What the synthesizer is saying: the end of anything else (stopped meanwhile) is ignored, so
  /// it cannot deactivate the audio session under a call that started since.
  private var utterance: AVSpeechUtterance?
  private let synthesizer = AVSpeechSynthesizer()

  override init() {
    super.init()
    synthesizer.delegate = self
  }

  /// Plays the gateway's audio; when the watch cannot play it (a format it does not read), it
  /// says `text` itself instead.
  func play(_ data: Data, mime: String, orSay text: String) {
    stop()
    do {
      try activate()
      let player = try AVAudioPlayer(data: data, fileTypeHint: ReplyPlayer.fileType(mime))
      player.delegate = self
      self.player = player
      guard player.play() else {
        throw CocoaError(.fileReadCorruptFile)
      }
      onChange?(true)
    } catch {
      log.error(
        "The reply (\(mime, privacy: .public), \(data.count) bytes) cannot be played: \(error.localizedDescription, privacy: .public)"
      )
      player = nil
      speak(text)
    }
  }

  /// Speaks the text in the voice of its language: the reply follows the user's language.
  func speak(_ text: String) {
    stop()
    do {
      try activate()
    } catch {
      log.error("No audio session for speech: \(error.localizedDescription, privacy: .public)")
    }
    let utterance = AVSpeechUtterance(string: text)
    utterance.voice = ReplyPlayer.voice(for: text)
    self.utterance = utterance
    synthesizer.speak(utterance)
    onChange?(true)
  }

  func stop() {
    let wasPlaying = player != nil || utterance != nil
    player?.stop()
    player = nil
    utterance = nil
    if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
    guard wasPlaying else { return }
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    onChange?(false)
  }

  private func activate() throws {
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playback, mode: .spokenAudio)
    try session.setActive(true)
  }

  private func finished() {
    player = nil
    utterance = nil
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    onChange?(false)
  }

  static func fileType(_ mime: String) -> String {
    switch mime.lowercased() {
    case "audio/wav", "audio/x-wav", "audio/wave": return "com.microsoft.waveform-audio"
    case "audio/mp4", "audio/m4a", "audio/x-m4a": return "public.mpeg-4-audio"
    case "audio/aac": return "public.aac-audio"
    default: return "public.mp3"
    }
  }

  /// A voice for the reply's language as the user set it (with its region), else any voice of
  /// that language, else the watch's.
  static func voice(for text: String) -> AVSpeechSynthesisVoice? {
    let language = ReplyLanguage.pick(text, preferred: Locale.preferredLanguages)
    let code = language.flatMap { Locale.Language(identifier: $0).languageCode?.identifier }
    return language.flatMap(AVSpeechSynthesisVoice.init(language:))
      ?? code.flatMap(AVSpeechSynthesisVoice.init(language:))
      ?? AVSpeechSynthesisVoice(language: AVSpeechSynthesisVoice.currentLanguageCode())
  }
}

extension ReplyPlayer: AVAudioPlayerDelegate {
  nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    Task { @MainActor in
      guard self.player === player else { return }
      self.finished()
    }
  }
}

extension ReplyPlayer: AVSpeechSynthesizerDelegate {
  nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    Task { @MainActor in
      guard self.utterance === utterance else { return }
      self.finished()
    }
  }
}
