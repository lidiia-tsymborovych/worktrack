"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { DemoClient } from "@/lib/api/resources";
import { UserRole } from "@/types/enums";

const PERSONAS = [
  { role: UserRole.OWNER, label: "Owner" },
  { role: UserRole.MANAGER, label: "Manager" },
  { role: UserRole.EMPLOYEE, label: "Employee" },
];

interface DemoBannerProps {
  role: UserRole;
  /** Whole hours, rounded up, until the demo company is deleted. */
  hoursLeft: number;
}

/** Says this is a demo, and lets the visitor see it as each role. */
export const DemoBanner = ({ role, hoursLeft }: DemoBannerProps) => {
  const router = useRouter();
  const queryClient = useQueryClient();

  const viewAs = useMutation({
    mutationFn: DemoClient.viewAs,
    // Nothing cached for the last person may show for the next one.
    onSuccess: () => {
      queryClient.clear();
      router.replace("/");
      router.refresh();
    },
  });

  const isSwitching = viewAs.isPending || viewAs.isSuccess;

  return (
    <section
      aria-label="Demo company"
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-border bg-brand-subtle px-6 py-2.5 text-sm"
    >
      <p className="text-foreground">
        <span className="font-semibold">Demo company.</span>{" "}
        <span className="text-muted-foreground">
          Deleted with all its data in about {hoursLeft}{" "}
          {hoursLeft === 1 ? "hour" : "hours"}.
        </span>
      </p>

      <div className="flex items-center gap-2">
        <span className="text-muted-foreground">View as</span>

        {PERSONAS.map((persona) => {
          const isCurrent = persona.role === role;

          return (
            <Button
              key={persona.role}
              type="button"
              size="xs"
              variant={isCurrent ? "primary" : "outline"}
              aria-pressed={isCurrent}
              disabled={isSwitching}
              isLoading={isSwitching && viewAs.variables === persona.role}
              onClick={() => {
                if (!isCurrent) viewAs.mutate(persona.role);
              }}
            >
              {persona.label}
            </Button>
          );
        })}
      </div>
    </section>
  );
};
