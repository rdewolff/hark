import { describe, expect, it } from "vitest";

import { toGatewayRequest, trustedSender } from "../src/request.ts";

describe("the scheme handler's request mapping", () => {
  it("forwards to the gateway without the headers a page could use to pass for something else", async () => {
    const request = new Request("hark-app://app/v1/admin/config?x=1", {
      method: "PATCH",
      headers: {
        origin: "hark-app://app",
        authorization: "Bearer stolen",
        "x-forwarded-host": "evil",
        "x-forwarded-for": "1.2.3.4",
        "content-type": "application/json",
      },
      body: JSON.stringify({ announce: "all" }),
      duplex: "half",
    } as RequestInit);
    const forwarded = toGatewayRequest(request)!;
    expect(forwarded.url).toBe("http://app/v1/admin/config?x=1");
    expect(forwarded.method).toBe("PATCH");
    for (const name of ["origin", "authorization", "x-forwarded-host", "x-forwarded-for"])
      expect(forwarded.headers.get(name)).toBeNull();
    expect(forwarded.headers.get("content-type")).toBe("application/json");
    expect(await forwarded.json()).toEqual({ announce: "all" });
  });

  it("answers only the app host", () => {
    expect(toGatewayRequest(new Request("hark-app://other/"))).toBeNull();
  });

  it("trusts only the app's own page for bridge calls", () => {
    expect(trustedSender("hark-app://app/")).toBe(true);
    expect(trustedSender("hark-app://app.evil/")).toBe(false);
    expect(trustedSender("https://example.com/")).toBe(false);
    expect(trustedSender(undefined)).toBe(false);
  });
});
