import { describe, expect, it } from "vitest";

import { speechVoice, uploadName } from "../src/openai.ts";

/** Bytes from text (one byte per character) and byte values. */
const bytes = (...parts: Array<string | number[]>) =>
  new Uint8Array(
    Buffer.concat(
      parts.map((part) =>
        typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part),
      ),
    ),
  );

describe("uploadName", () => {
  it("names a recording by what its bytes are", () => {
    const m4a = bytes([0, 0, 0, 0x18], "ftypM4A ", [0, 0]);
    expect(uploadName(m4a, "audio/aac")).toEqual({ name: "audio.m4a", type: "audio/mp4" });
    expect(uploadName(bytes("RIFF", [0, 0, 0, 0], "WAVEfmt "), "audio/mp4")).toEqual({
      name: "audio.wav",
      type: "audio/wav",
    });
    expect(uploadName(bytes("ID3", [4, 0]), "audio/mp4").name).toBe("audio.mp3");
    // An MPEG layer III frame, then an ADTS (raw AAC) frame.
    expect(uploadName(bytes([0xff, 0xfb, 0x90, 0x00]), "audio/aac").name).toBe("audio.mp3");
    expect(uploadName(bytes([0xff, 0xf1, 0x50, 0x80]), "audio/aac")).toEqual({
      name: "audio.aac",
      type: "audio/aac",
    });
  });

  it("falls back on the content type for bytes it does not know", () => {
    const unknown = bytes("????????????");
    expect(uploadName(unknown, "audio/mpeg").name).toBe("audio.mp3");
    expect(uploadName(unknown, "audio/x-wav").name).toBe("audio.wav");
    expect(uploadName(unknown, "audio/x-m4a").name).toBe("audio.m4a");
  });
});

describe("speechVoice", () => {
  it("takes the configured voice, else the call's when speech has it, else marin", () => {
    expect(speechVoice("cedar", "marin")).toBe("cedar");
    expect(speechVoice(null, "marin")).toBe("marin");
    expect(speechVoice(null, "cedar")).toBe("cedar");
    expect(speechVoice(null, "brise")).toBe("marin");
  });
});
