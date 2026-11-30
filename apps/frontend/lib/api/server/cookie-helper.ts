import { cookies } from "next/headers";

export async function getCookieHeader(): Promise<string> {
  const cookieStore = await cookies();

  return cookieStore
    .getAll()
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

/** Whether the browser holds a session the backend could recognise. */
export async function hasSessionCookie(): Promise<boolean> {
  const cookieStore = await cookies();

  return cookieStore.has("access_token") || cookieStore.has("refresh_token");
}
