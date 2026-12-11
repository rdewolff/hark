# Hark Mobile Privacy Policy

Last updated December 11, 2026.

Hark for iPhone, iPad, and Apple Watch lets you talk to a T3 Code workspace through a Hark gateway. You or your organization choose and operate the gateway used for ordinary use.

## Publisher and privacy contact

Whisperit SA, Prilly, Switzerland, publishes Hark. To ask about privacy, exercise your rights, or request deletion of data Whisperit controls, write to [info@whisperit.ai](mailto:info@whisperit.ai).

## Pairing and preferences

When you pair your device, the app sends the pairing code and a device label to the gateway you enter or scan. The gateway uses them to authorize the device. It records the label, a generated device identifier, and pairing and last-seen times. It keeps a hash of the device token. The phone stores the gateway address and token in the system Keychain. If you use Hark on Apple Watch, the watch receives the pairing from your iPhone.

Hark stores your captions and keep-awake preferences on your phone. When you scan a pairing QR code, the camera reads the code on the device. Camera access is optional if you enter the address and code manually.

## Voice, conversations, and coding activity

- **iPhone and iPad calls.** When you start a call and allow microphone access, live audio goes from your device to OpenAI over an encrypted connection. The gateway establishes the session and receives conversation events, including transcripts, so it can coordinate responses and show captions.
- **Apple Watch.** A recorded voice message goes to your gateway, either directly or through your paired iPhone, for transcription by OpenAI. A live call from the watch, when available, relays the audio through the gateway to OpenAI. The gateway processes audio in memory. It does not keep an audio recording.
- **Requests and coding context.** The gateway may send OpenAI your request, recent conversation text, assistant instructions, relevant thread details and tool results to produce an answer or take an action you request. OpenAI may receive a pseudonymous device-derived identifier for abuse prevention. The gateway sends relevant requests to the connected T3 Code workspace. T3 Code and the model providers configured there process that information under the workspace operator's settings and agreements.

Your gateway operator chooses and supplies the OpenAI account and API configuration. OpenAI may process information in the United States or other locations under the selected service and account settings. See [OpenAI's API data controls](https://developers.openai.com/api/docs/guides/your-data) for retention and available controls.

Hark's mobile app does not include advertising, advertising tracking, or a publisher-operated analytics SDK. In ordinary self-hosted use, the publisher does not receive your workspace, conversations, or API credentials through the app.

## Retention and privacy choices

By default, the gateway keeps up to 40 recent conversation entries, along with thread status, notifications, device authorization records and call duration records. The gateway operator can disable future conversation history and remove existing gateway records. T3 Code and OpenAI have their own retention settings. Turning off captions hides them in the mobile interface and does not change the processing needed to handle a call.

You can stop a call and disable microphone or camera access in your device settings. Choose **Unpair this device** in Hark to remove the pairing from the phone. The gateway operator can revoke device access and delete corresponding records on the gateway. Contact your workspace operator for records held by that workspace or its service providers.

## Apple App Review demo

For App Review, Whisperit operates a temporary gateway in Switzerland with a separate sample workspace. Tailscale provides the HTTPS connection to the demo. OpenAI processes voice and requests under Whisperit's demo API project. The demo does not retain conversation history. Whisperit revokes access and deletes the demo's local pairing and usage records at the end of the review.
