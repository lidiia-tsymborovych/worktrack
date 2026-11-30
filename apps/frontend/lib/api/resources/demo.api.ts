"use client";

import { UserRole } from "@/types/enums";
import { apiClient, basicClient, createClient } from "../core/";

const demo = createClient({ endpoint: "demo", client: basicClient });
const demoSession = createClient({ endpoint: "demo", client: apiClient });

export const DemoClient = {
  /** Builds a demo company and signs the browser in as its owner. */
  start: () => demo.post<{ success: boolean }>(),

  viewAs: (role: UserRole) =>
    demoSession.post<{ success: boolean }>("/view-as", { role }),
};
