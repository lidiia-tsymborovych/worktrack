import { cache } from "react";
import { redirect } from "next/navigation";

import { CurrentUser } from "@/types";
import { UserRole } from "@/types/enums";
import { hasManagerAccess } from "@/lib/utils/user";
import { hasSessionCookie } from "./cookie-helper";
import { backendFailure, readBackend } from "./read-backend";

const UNAUTHORIZED = 401;
const CURRENT_USER_PATH = "/users/me";

/**
 * The signed-in person, or null when nobody is signed in. Once per request:
 * the layout and a page's access guard both ask.
 *
 * Only a 401 means signed out. A backend that is waking up, down or failing
 * throws instead, so the error page can wait for it with the session intact.
 */
export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  // Without a session there is nobody to look up, so a first visit doesn't
  // wait on a sleeping backend.
  if (!(await hasSessionCookie())) {
    return null;
  }

  const res = await readBackend(CURRENT_USER_PATH);

  if (res.status === UNAUTHORIZED) {
    return null;
  }

  if (!res.ok) {
    throw backendFailure(CURRENT_USER_PATH, res);
  }

  return (await res.json()) as CurrentUser;
});

/**
 * Guard for pages only owners and managers may open. Anyone else is sent to
 * `/`, which routes employees on to their timesheet.
 */
export async function requireManagerAccess(): Promise<CurrentUser> {
  const user = await getCurrentUser();

  if (!user || !hasManagerAccess(user.role)) {
    redirect("/");
  }

  return user;
}

export async function requireOwnerAccess(): Promise<CurrentUser> {
  const user = await getCurrentUser();

  if (!user || user.role !== UserRole.OWNER) {
    redirect("/");
  }

  return user;
}
