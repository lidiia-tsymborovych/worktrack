import { BACKEND_URL } from "@/lib/constants/backend-url";

import { getCookieHeader } from "./cookie-helper";

// A backend asleep on free hosting holds the request until it wakes, which can
// take a minute. Giving up sooner shows the waking-up page instead of a blank tab.
const READ_TIMEOUT_MS = 10_000;

/**
 * A GET to the backend with the visitor's cookies. Throws when the backend
 * can't be reached in time.
 */
export async function readBackend(path: string): Promise<Response> {
  return fetch(`${BACKEND_URL}${path}`, {
    cache: "no-store",
    headers: { Cookie: await getCookieHeader() },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
}

/** The backend answered, but with an error: it is starting, down or broken. */
export const backendFailure = (path: string, res: Response) =>
  new Error(`GET ${path} answered ${res.status}`);
