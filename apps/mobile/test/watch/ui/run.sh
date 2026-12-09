#!/bin/sh
# The simulator checks of SPEC-WATCH.md §0, in order, against the stub gateway over HTTPS.
#
#   IPHONE=<udid> WATCH=<udid> APP=<Hark.app from a Release simulator build> OUT=<empty folder> \
#     apps/mobile/test/watch/ui/run.sh
#
# The two simulators must be booted and paired (`xcrun simctl pair`), and the app built with
# simulator signing (not CODE_SIGNING_ALLOWED=NO): without entitlements the simulator's Keychain
# refuses the app, and the pairing does not survive a relaunch. It adds a throwaway root
# certificate to both, installs the apps, pairs the iPhone app through its pairing screen, runs
# the watch app's UI tests, and stops, refuses and unpairs things between them as each test
# needs. Screenshots end up in $OUT/shots. Needs Node, and `say` (macOS); `lame` makes the spoken
# reply real speech, otherwise the stub sends silent MP3 frames of the same length.
set -eu
: "${IPHONE:?}" "${WATCH:?}" "${APP:?}" "${OUT:?}"
here=$(cd "$(dirname "$0")" && pwd)
port=${PORT:-18443}
base="https://127.0.0.1:$port"
mkdir -p "$OUT/results" "$OUT/shots"

"$here/../make-certs.sh" "$OUT/certs" > /dev/null
xcrun simctl keychain "$IPHONE" add-root-cert "$OUT/certs/ca.pem"
xcrun simctl keychain "$WATCH" add-root-cert "$OUT/certs/ca.pem"

say -o "$OUT/sample.m4a" --file-format=m4af --data-format=aac@16000 "What's running right now?"
say -o "$OUT/sample-long.m4a" --file-format=m4af --data-format=aac@16000 --bit-rate=32000 \
  "In the website project, start a thread to add a dark mode toggle to the settings page. Use the existing theme hook, keep the current colors for the light mode, and add a test that switches between the two. When it is done, tell me which files changed and whether the tests pass. Also tell the login thread to add a test for password reset, and stop the migration thread if it is still running."
reply=""
if command -v lame > /dev/null; then
  say -o "$OUT/reply.aiff" "Two threads are working: the login redirect fix and the dark mode toggle, which has a question for you. The billing migration finished half an hour ago."
  lame --quiet -m m -b 128 "$OUT/reply.aiff" "$OUT/reply.mp3"
  reply="--reply-audio $OUT/reply.mp3"
fi

# shellcheck disable=SC2086
node "$here/../stub-gateway.mjs" --port "$port" --tls "$OUT/certs" $reply > "$OUT/stub.log" 2>&1 &
stub=$!
trap 'kill $stub 2> /dev/null' EXIT
sleep 1

# App Store Connect refuses a watch app that does not declare its required-reason APIs. Its
# manifest is the iPhone app's: React Native's pod install writes one with every pod's reasons and
# adds it to each application target, the watch app included. The watch uses UserDefaults (CA92.1)
# and the time since boot (35F9.1).
if plutil -convert json -o - "$APP/Watch/HarkWatch.app/PrivacyInfo.xcprivacy" 2> /dev/null |
  grep -q '"CA92.1"' &&
  plutil -convert json -o - "$APP/Watch/HarkWatch.app/PrivacyInfo.xcprivacy" | grep -q '"35F9.1"'; then
  echo "passed privacy-manifest"
else
  echo "FAILED privacy-manifest"
fi

xcrun simctl install "$IPHONE" "$APP"
xcrun simctl install "$WATCH" "$APP/Watch/HarkWatch.app"
xcrun simctl privacy "$WATCH" grant microphone dev.hark.voice.watch

phone() {
  name=${2:-$1}
  TEST_RUNNER_HARK_BASE_URL="$base" xcodebuild test -project "$here/HarkUITests.xcodeproj" \
    -scheme PhoneUITests -destination "id=$IPHONE" -derivedDataPath "$OUT/build" \
    -resultBundlePath "$OUT/results/$name.xcresult" -only-testing:"PhoneUITests/PhoneUITests/$1" \
    > "$OUT/results/$name.log" 2>&1 && echo "passed $name" || echo "FAILED $name (see $OUT/results/$name.log)"
}
watch() {
  name=$1
  shift
  only=""
  for test in "$@"; do only="$only -only-testing:WatchUITests/WatchUITests/$test"; done
  # shellcheck disable=SC2086
  TEST_RUNNER_HARK_BASE_URL="$base" TEST_RUNNER_HARK_SAMPLE="$OUT/sample.m4a" \
    TEST_RUNNER_HARK_SAMPLE_LONG="$OUT/sample-long.m4a" xcodebuild test \
    -project "$here/HarkUITests.xcodeproj" -scheme WatchUITests -destination "id=$WATCH" \
    -derivedDataPath "$OUT/build" -resultBundlePath "$OUT/results/$name.xcresult" $only \
    > "$OUT/results/$name.log" 2>&1 && echo "passed $name" || echo "FAILED $name (see $OUT/results/$name.log)"
}

phone testPair
watch messages test01TypedMessageDirect test02RecordedMessageDirect \
  test03TypedMessageThroughPhone test04LongRecordingThroughPhone
watch threads test05ThreadsAndMarkAsRead
watch call test15LiveCall test17HangUpWhileConnecting test16NoLiveCallThroughThePhone
watch problems test06NothingHeard test07SignInExpired test08NoOpenAIKey test09GatewayUnreachable

xcrun simctl terminate "$IPHONE" dev.hark.voice || true
watch phone-not-running test10PhoneAppNotRunning

xcrun simctl privacy "$WATCH" revoke microphone dev.hark.voice.watch
watch microphone test11MicrophoneRefused
xcrun simctl privacy "$WATCH" grant microphone dev.hark.voice.watch

phone testUnpair
watch unpaired test12Unpaired

# Last: the simulator's WatchConnectivity does not recover cleanly from a shut-down iPhone.
phone testPair pair-again
watch paired-again test14PairedAgain
xcrun simctl shutdown "$IPHONE"
watch phone-off test13PhoneUnreachable test18KeptTokenWithThePhoneOff
xcrun simctl boot "$IPHONE"
xcrun simctl bootstatus "$IPHONE" -b > /dev/null

for result in "$OUT"/results/*.xcresult; do
  xcrun xcresulttool export attachments --path "$result" --output-path "$OUT/shots/$(basename "$result" .xcresult)" > /dev/null 2>&1 || true
done
echo "screenshots: $OUT/shots"
