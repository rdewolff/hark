import AVFAudio
import ExpoModulesCore

struct CallRecord: Record {
  @Field var state: String = "connecting"
  @Field var titles: [String: String] = [:]
  @Field var muted: Bool = false
  @Field var ending: Bool = false
}

struct StateRecord: Record {
  @Field var status: String = ""
  @Field var action: String?
  @Field var call: CallRecord?
}

/// JavaScript's side of `CarPlayLink` (src/carplay.ts).
public class HarkCarPlayModule: Module {
  public func definition() -> ModuleDefinition {
    Name("HarkCarPlay")

    Events("onConnection", "onOpen", "onCommand")

    /// Whether a car is connected now. Events report changes after this.
    AsyncFunction("isConnected") { () -> Bool in
      MainActor.assumeIsolated { CarPlayLink.shared.connected }
    }.runOnQueue(.main)

    /// Milliseconds since Hark came to the front of the car's screen, which this consumes.
    AsyncFunction("takeOpeningAge") { () -> Double? in
      MainActor.assumeIsolated { CarPlayLink.shared.takeOpeningAge() }
    }.runOnQueue(.main)

    AsyncFunction("show") { (record: StateRecord) in
      let call = record.call.map {
        CarPlayState.Call(state: $0.state, titles: $0.titles, muted: $0.muted, ending: $0.ending)
      }
      let state = CarPlayState(status: record.status, action: record.action, call: call)
      MainActor.assumeIsolated { CarPlayLink.shared.show(state) }
    }.runOnQueue(.main)

    /// The car can't show the phone's permission prompt, so a call from it needs the answer first.
    AsyncFunction("microphonePermission") { () -> String in
      if #available(iOS 17.0, *) {
        switch AVAudioApplication.shared.recordPermission {
        case .granted: return "granted"
        case .denied: return "denied"
        default: return "undetermined"
        }
      }
      switch AVAudioSession.sharedInstance().recordPermission {
      case .granted: return "granted"
      case .denied: return "denied"
      default: return "undetermined"
      }
    }

    OnStartObserving { [weak self] in
      let send: (String, [String: Any]) -> Void = { event, body in self?.sendEvent(event, body) }
      DispatchQueue.main.async {
        MainActor.assumeIsolated { CarPlayLink.shared.send = send }
      }
    }

    OnStopObserving {
      DispatchQueue.main.async {
        MainActor.assumeIsolated { CarPlayLink.shared.send = nil }
      }
    }
  }
}
