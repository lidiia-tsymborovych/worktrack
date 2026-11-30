import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getCurrentUser } from "./auth";

vi.mock("@/lib/constants/backend-url", () => ({
  BACKEND_URL: "http://backend.test",
}));

const browserCookies = vi.hoisted(() => new Map<string, string>());

vi.mock("next/headers", () => ({
  cookies: async () => ({
    has: (name: string) => browserCookies.has(name),
    getAll: () => [...browserCookies].map(([name, value]) => ({ name, value })),
  }),
}));

const backendAnswers = (answer: () => Promise<Response>) => {
  const fetchMock = vi.fn(answer);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

describe("getCurrentUser", () => {
  beforeEach(() => browserCookies.set("access_token", "token"));

  afterEach(() => {
    browserCookies.clear();
    vi.unstubAllGlobals();
  });

  it("answers signed out without asking the backend when there is no session", async () => {
    browserCookies.clear();
    const fetchMock = backendAnswers(() => Promise.reject(new Error("asleep")));

    await expect(getCurrentUser()).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers signed out when the backend refuses the session", async () => {
    backendAnswers(async () => new Response(null, { status: 401 }));

    await expect(getCurrentUser()).resolves.toBeNull();
  });

  it.each([
    ["answers with an error", async () => new Response(null, { status: 502 })],
    ["can't be reached", () => Promise.reject(new TypeError("fetch failed"))],
  ])(
    "throws rather than signing out when the backend %s",
    async (_case, answer) => {
      backendAnswers(answer);

      await expect(getCurrentUser()).rejects.toThrow();
    },
  );
});
