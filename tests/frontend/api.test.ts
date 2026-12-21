import { describe, expect, it } from "vitest";
import { toFailure } from "../../src/frontend/api";

describe("toFailure", () => {
  it("keeps the backend's own body, details included", () => {
    const f = toFailure({
      response: {
        status: 502,
        data: {
          error: "restic failed (exit 1): Fatal: x",
          code: "failed",
          details: {
            exitCode: 1,
            stderr: "Fatal: x",
            stdout: "",
            command: "restic",
            hint: null,
          },
        },
      },
    });
    expect(f).toMatchObject({
      error: "restic failed (exit 1): Fatal: x",
      status: 502,
      details: { stderr: "Fatal: x" },
    });
  });

  it("falls back to a text body or the error's message, never a generic line", () => {
    expect(
      toFailure({ response: { status: 500, data: "Bad gateway from proxy" } })
        .error,
    ).toBe("Bad gateway from proxy");
    expect(toFailure(new Error("Network Error")).error).toBe("Network Error");
  });
});
