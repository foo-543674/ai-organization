import { describe, expect, it } from "vitest";
import { createApiClient } from "./api-client";

describe("createApiClient", () => {
  it("reads context additions and rejects incomplete entries", async () => {
    const api = createApiClient((url) => {
      expect(url).toBe("/api/context-additions");
      return Promise.resolve(new Response(JSON.stringify({ contextAdditions: [{}] })));
    });
    expect(await api.fetchContextAdditions()).toEqual({
      ok: false,
      message: "サーバーの応答の形が想定と違います",
    });
  });

  it("posts both decision fields and rejects a malformed answer", async () => {
    const answer = { judgment: "A", reason: "fast" };
    const sent: unknown[] = [];
    const api = createApiClient((url, init) => {
      sent.push([url, init?.method, init?.body]);
      return Promise.resolve(new Response("{}"));
    });
    expect((await api.fetchEscalations()).ok).toBe(false);
    expect((await api.answerEscalation("q:1", answer)).ok).toBe(false);
    expect(sent).toEqual([
      ["/api/escalations", undefined, undefined],
      ["/api/escalations/q%3A1/decision", "POST", JSON.stringify(answer)],
    ]);
  });

  it("reports a network failure as a failed result instead of rejecting", async () => {
    const api = createApiClient(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await api.fetchWorkBoard()).toEqual({
      ok: false,
      message: "サーバーに接続できませんでした",
    });
  });

  it("uses the server's error message when the request is refused", async () => {
    const api = createApiClient(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: "invalid-request", message: "空です" } }), {
          status: 400,
        }),
      ),
    );
    expect(await api.submitRequest("")).toEqual({ ok: false, message: "空です" });
  });
});

it.each(["secret", undefined])("sends bearer credentials only when supplied (%s)", async (key) => {
  const seen: Headers[] = [];
  const api = createApiClient((_, init) => {
    seen.push(new Headers(init?.headers));
    return Promise.resolve(new Response("{}"));
  }, key);
  await api.fetchWorkBoard();
  await api.submitRequest("test");
  expect(seen.map((h) => h.get("authorization"))).toEqual(
    key ? ["Bearer secret", "Bearer secret"] : [null, null],
  );
  expect(seen[1]?.get("content-type")).toBe("application/json");
});
