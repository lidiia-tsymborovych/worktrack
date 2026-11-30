"use client";

import { Loader2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { StandaloneNotice } from "@/app/components/shared/StandaloneNotice";
import { useBackendRecovery } from "@/hooks/useBackendRecovery";

interface ErrorPageProps {
  error: unknown;
  retry: () => void;
}

export default function ErrorPage({ error, retry }: ErrorPageProps) {
  const backend = useBackendRecovery(retry, error);

  // Brief while the backend is asked; it decides which notice is true.
  if (backend === "checking") return null;

  const tryAgain = (
    <Button type="button" className="w-full" onClick={retry}>
      Try again
    </Button>
  );

  if (backend === "up") {
    return (
      <StandaloneNotice
        title="Something went wrong"
        message="This page couldn't be shown. Try again, or go back to WorkTrack."
        action={tryAgain}
      />
    );
  }

  if (backend === "gave-up") {
    return (
      <StandaloneNotice
        title="Can't reach WorkTrack"
        message="The server still isn't answering. You're still signed in: try again in a moment."
        action={tryAgain}
      />
    );
  }

  return (
    <StandaloneNotice
      title="WorkTrack is waking up"
      message="The server is starting after a quiet spell, usually in under a minute. You're still signed in."
      action={
        <p
          role="status"
          className="flex items-center justify-center gap-2 py-2 text-sm text-muted-foreground"
        >
          <Loader2 className="size-4 animate-spin" aria-hidden="true" />
          The page opens as soon as it&apos;s up.
        </p>
      }
    />
  );
}
