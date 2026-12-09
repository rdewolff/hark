import Foundation
import Testing

@testable import RelayCore

@Suite struct WatchLinkTests {
  @Test func everyMessageSurvivesTheTrip() {
    let messages: [LinkMessage] = [
      .request(LinkRequest(id: "a", route: .state)),
      .request(LinkRequest(id: "b", route: .turn, text: "What's running?", speak: true)),
      .request(LinkRequest(id: "c", route: .turn, mime: "audio/mp4", uploadParts: 3, speak: false)),
      .request(LinkRequest(id: "d", route: .clearInbox)),
      .upload(id: "c", index: 2, data: Data([1, 2, 3])),
      .poll(id: "b"),
      .result(LinkResult(id: "b", status: 200, body: Data("{}".utf8))),
      .result(LinkResult(id: "b", status: 200, body: nil, bodyParts: 2, audioParts: 4, audioMime: "audio/mpeg")),
      .part(id: "b", kind: .audio, index: 3, data: Data([9])),
    ]
    for message in messages {
      #expect(LinkMessage(message.dictionary) == message)
    }
  }

  @Test func otherBuildsAndGarbageAreNotRead() {
    var other = LinkMessage.poll(id: "x").dictionary
    other["v"] = 2
    #expect(LinkMessage(other) == nil)
    #expect(LinkMessage.isOtherVersion(other))
    #expect(LinkMessage(["v": 1, "op": "poll"]) == nil)
    #expect(LinkMessage(["v": 1, "op": "launch", "id": "x"]) == nil)
    #expect(LinkMessage(["v": 1, "op": "request", "id": "x", "route": "shell", "uploadParts": 0]) == nil)
    #expect(!LinkMessage.isOtherVersion(["hello": "there"]))
  }

  @Test func acknowledgementsSurviveTheTrip() {
    for ack: LinkAck in [.accepted, .refused(.unpaired), .refused(.incomplete), .pending(.working), .pending(.unknown)] {
      #expect(LinkAck(ack.dictionary) == ack)
    }
    #expect(LinkAck(["v": 7, "ack": "accepted"]) == .refused(.version))
  }

  @Test func pairingTravelsByContextAndCanBeTakenBack() {
    let pairing = LinkPairing(baseUrl: "https://mac.tail.ts.net:8443", token: "tok")
    #expect(LinkPairing.from(context: LinkPairing.context(pairing)) == .some(pairing))
    #expect(LinkPairing.from(context: LinkPairing.context(nil)) == .some(nil))
    #expect(LinkPairing.from(context: ["v": 3]) == nil)
  }

  @Test func splitsIntoPartsThatFitAMessage() {
    let data = Data(repeating: 7, count: WatchLink.partSize * 2 + 5)
    let parts = WatchLink.split(data)
    #expect(parts.map(\.count) == [WatchLink.partSize, WatchLink.partSize, 5])
    #expect(parts.reduce(Data(), +) == data)
    #expect(WatchLink.split(Data()).count == 1)
  }
}

@Suite struct AssemblerTests {
  @Test func aSmallAnswerIsOneMessage() {
    var assembler = LinkAssembler()
    let events = assembler.accept(.result(LinkResult(id: "a", status: 200, body: Data("{}".utf8))))
    #expect(events == [.body(id: "a", status: 200, body: Data("{}".utf8), audioToFollow: false)])
    // Sent again after a poll: already handed out.
    #expect(assembler.accept(.result(LinkResult(id: "a", status: 200, body: Data("{}".utf8)))).isEmpty)
  }

  @Test func partsInAnyOrderMakeTheWholeAnswer() {
    var assembler = LinkAssembler()
    let body = Data("{\"reply\":\"hello\"}".utf8)
    let audio = Data(repeating: 1, count: 100)
    var events: [LinkAssembler.Event] = []
    events += assembler.accept(.part(id: "t", kind: .audio, index: 1, data: audio.suffix(50)))
    events += assembler.accept(.part(id: "t", kind: .body, index: 0, data: body))
    #expect(events.isEmpty)
    events += assembler.accept(
      .result(LinkResult(id: "t", status: 200, body: nil, bodyParts: 1, audioParts: 2, audioMime: "audio/mpeg")))
    #expect(events == [.body(id: "t", status: 200, body: body, audioToFollow: true)])
    events = assembler.accept(.part(id: "t", kind: .audio, index: 0, data: audio.prefix(50)))
    #expect(events == [.audio(id: "t", data: audio, mime: "audio/mpeg")])
    #expect(assembler.accept(.part(id: "t", kind: .audio, index: 0, data: audio.prefix(50))).isEmpty)
  }

  @Test func aQueuedFileCompletesTheAudioWhateverCameBefore() {
    var assembler = LinkAssembler()
    let audio = Data(repeating: 2, count: 10)
    #expect(assembler.acceptAudioFile(id: "q", data: audio, mime: "audio/mpeg") == [.audio(id: "q", data: audio, mime: "audio/mpeg")])
    let events = assembler.accept(
      .result(LinkResult(id: "q", status: 200, body: Data("{}".utf8), audioParts: 3, audioMime: "audio/mpeg")))
    #expect(events == [.body(id: "q", status: 200, body: Data("{}".utf8), audioToFollow: true)])
    #expect(assembler.accept(.part(id: "q", kind: .audio, index: 0, data: audio)).isEmpty)
  }

  @Test func forgetsWhatNeverCompleted() {
    var assembler = LinkAssembler()
    let start = Date(timeIntervalSince1970: 0)
    _ = assembler.accept(.part(id: "lost", kind: .body, index: 1, data: Data([1])), now: start)
    assembler.prune(olderThan: 60, now: start.addingTimeInterval(61))
    let events = assembler.accept(
      .result(LinkResult(id: "lost", status: 200, body: nil, bodyParts: 2)), now: start.addingTimeInterval(62))
    #expect(events.isEmpty)
  }
}
