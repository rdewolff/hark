import { errorDetail, type LiveEndpoint } from "./live.ts";

/**
 * The OpenAI requests a turn makes, with `fetch` as the rest of the gateway does: file
 * transcription (`POST /v1/audio/transcriptions`), the Responses API (`POST /v1/responses`) and
 * speech (`POST /v1/audio/speech`), as documented at developers.openai.com/api/reference.
 */

export type OpenAIErrorCode = "openai_auth" | "openai_quota" | "bad_request" | "turn_failed";

export class OpenAIError extends Error {
  override readonly name = "OpenAIError";
  readonly code: OpenAIErrorCode;
  readonly status: number | undefined;
  constructor(message: string, code: OpenAIErrorCode, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface RequestOptions {
  safetyId?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/** The built-in voices of the speech endpoint. Live has more, and those this one lacks fail here. */
export const SPEECH_VOICES = [
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
];

/** The voice of a spoken reply: the configured one, else the call's voice where speech has it. */
export function speechVoice(configured: string | null, liveVoice: string): string {
  return configured ?? (SPEECH_VOICES.includes(liveVoice) ? liveVoice : "marin");
}

/**
 * One POST. A deadline the caller set (an `AbortSignal`) is passed through as it is; every other
 * failure becomes an `OpenAIError`. `badRequest` is what a 400 means for this endpoint.
 */
async function post(
  endpoint: LiveEndpoint,
  path: string,
  body: string | FormData,
  options: RequestOptions & { what: string; badRequest: OpenAIErrorCode },
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${endpoint.baseUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${endpoint.apiKey}`,
        // FormData sets its own multipart boundary.
        ...(typeof body === "string" ? { "content-type": "application/json" } : {}),
        ...(options.safetyId ? { "openai-safety-identifier": options.safetyId } : {}),
      },
      body,
      signal: options.signal ?? null,
    });
  } catch (error) {
    const name = (error as Error).name;
    if (name === "AbortError" || name === "TimeoutError") throw error;
    throw new OpenAIError(`Could not reach OpenAI: ${(error as Error).message}`, "turn_failed");
  }
  if (response.ok) return response;
  const detail = await errorDetail(response);
  if (response.status === 401)
    throw new OpenAIError(`OpenAI rejected the API key. ${detail}`.trim(), "openai_auth", 401);
  if (response.status === 429)
    throw new OpenAIError(
      `OpenAI rate limit or quota reached. ${detail}`.trim(),
      "openai_quota",
      429,
    );
  throw new OpenAIError(
    `OpenAI ${options.what} failed (${response.status}). ${detail}`.trim(),
    response.status === 400 ? options.badRequest : "turn_failed",
    response.status,
  );
}

/**
 * A successful answer's JSON. A body that is not JSON, or breaks off, is OpenAI failing; the
 * caller's deadline still passes through as it is.
 */
async function readJson(response: Response, what: string): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    const name = (error as Error).name;
    if (name === "AbortError" || name === "TimeoutError") throw error;
    throw new OpenAIError(
      `OpenAI's ${what} answer could not be read: ${(error as Error).message}`,
      "turn_failed",
      response.status,
    );
  }
}

/**
 * A file name and type that let OpenAI identify the recording, which it requires. The bytes decide
 * where they can: `audio/aac` is often an MPEG-4 file, and the content type a client sends is a
 * label, not a guarantee.
 */
export function uploadName(bytes: Uint8Array, contentType: string): { name: string; type: string } {
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (ascii(4, 8) === "ftyp") return { name: "audio.m4a", type: "audio/mp4" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE")
    return { name: "audio.wav", type: "audio/wav" };
  if (ascii(0, 3) === "ID3") return { name: "audio.mp3", type: "audio/mpeg" };
  if (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) {
    // A frame sync: layer bits 00 mark ADTS (raw AAC), anything else MPEG audio.
    return ((bytes[1] ?? 0) & 0x06) === 0
      ? { name: "audio.aac", type: "audio/aac" }
      : { name: "audio.mp3", type: "audio/mpeg" };
  }
  if (contentType === "audio/mpeg") return { name: "audio.mp3", type: "audio/mpeg" };
  if (contentType === "audio/wav" || contentType === "audio/x-wav")
    return { name: "audio.wav", type: "audio/wav" };
  return { name: "audio.m4a", type: "audio/mp4" };
}

/** The words in one recorded utterance; empty when there were none. */
export async function transcribe(
  endpoint: LiveEndpoint,
  audio: { bytes: Uint8Array; contentType: string },
  options: RequestOptions & { model: string },
): Promise<string> {
  const { name, type } = uploadName(audio.bytes, audio.contentType);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(audio.bytes)], { type }), name);
  form.append("model", options.model);
  form.append("response_format", "json");
  const response = await post(endpoint, "/audio/transcriptions", form, {
    ...options,
    what: "transcription",
    // A recording OpenAI cannot read is the client's to fix.
    badRequest: "bad_request",
  });
  const body = (await readJson(response, "transcription")) as { text?: unknown } | null;
  return typeof body?.text === "string" ? body.text : "";
}

export interface ResponseItem {
  type: string;
  [key: string]: unknown;
}

/** One Responses API request. */
export async function respond(
  endpoint: LiveEndpoint,
  body: Record<string, unknown>,
  options: RequestOptions = {},
): Promise<{ id: string; output: ResponseItem[] }> {
  const response = await post(endpoint, "/responses", JSON.stringify(body), {
    ...options,
    what: "request",
    // A request OpenAI refuses (a tool schema, a model name) is not the client's to fix.
    badRequest: "turn_failed",
  });
  const result = (await readJson(response, "Responses")) as {
    id?: unknown;
    output?: unknown;
  } | null;
  if (typeof result?.id !== "string" || !Array.isArray(result.output))
    throw new OpenAIError("OpenAI's answer had no id or output.", "turn_failed", response.status);
  return { id: result.id, output: result.output as ResponseItem[] };
}

/** The speech endpoint's longest input. */
const SPEECH_INPUT_CHARS = 4_096;

/** `text` read aloud, as MP3. */
export async function synthesize(
  endpoint: LiveEndpoint,
  text: string,
  options: RequestOptions & { model: string; voice: string },
): Promise<Uint8Array> {
  const response = await post(
    endpoint,
    "/audio/speech",
    JSON.stringify({
      model: options.model,
      input: text.slice(0, SPEECH_INPUT_CHARS),
      voice: options.voice,
      response_format: "mp3",
    }),
    { ...options, what: "speech", badRequest: "turn_failed" },
  );
  return new Uint8Array(await response.arrayBuffer());
}
