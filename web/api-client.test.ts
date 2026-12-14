import { describe, expect, it } from "vitest";
import { createApiClient } from "./api-client";

describe("createApiClient", () => {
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
