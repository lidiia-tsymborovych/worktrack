import { OwnerSetupState } from "@/types/Onboarding";

import { backendFailure, readBackend } from "./read-backend";

const SETUP_STATE_PATH = "/onboarding/owner/setup-state";

export async function getOwnerSetupState(): Promise<OwnerSetupState> {
  const res = await readBackend(SETUP_STATE_PATH);

  if (!res.ok) {
    throw backendFailure(SETUP_STATE_PATH, res);
  }

  return (await res.json()) as OwnerSetupState;
}
