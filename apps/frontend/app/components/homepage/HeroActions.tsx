"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMutation } from "@tanstack/react-query";
import { CircleAlert, Mail } from "lucide-react";

import { Button, buttonVariants } from "@/components/ui/button";
import { useIsTakingLong } from "@/hooks/useIsTakingLong";
import { getErrorMessage, isApiMessageError } from "@/lib/api/errors";
import { DemoClient } from "@/lib/api/resources";
import { cn } from "@/lib/utils/cn";

import { SlowStartNotice } from "../shared/SlowStartNotice";

// Longer than a backend that is awake ever takes to build a demo.
const SLOW_DEMO_MS = 5_000;
const TOO_MANY_REQUESTS = 429;

// An outline drawn in the background colour, for the dark hero.
const ON_DARK_OUTLINE_CLASS =
  "border-background/30 text-background hover:bg-background/10 hover:text-background";

const demoErrorMessage = (error: unknown) => {
  if (isApiMessageError(error) && error.statusCode === TOO_MANY_REQUESTS) {
    return "Several demos were started from here in the last hour. Try again later.";
  }

  // `fetch` itself failed: no answer came back.
  if (error instanceof TypeError) {
    return "WorkTrack can't be reached right now. Try again in a moment.";
  }

  return getErrorMessage(error);
};

/** The hero's ways in: the demo, a company of your own, or signing in. */
export const HeroActions = () => {
  const router = useRouter();

  const demo = useMutation({
    mutationFn: DemoClient.start,
    // `/` sends the new owner on to their first page.
    onSuccess: () => {
      router.replace("/");
      router.refresh();
    },
    // Shown under the button instead of as a toast.
    onError: () => {},
  });

  // Stays busy until the browser leaves for the app.
  const isStartingDemo = demo.isPending || demo.isSuccess;
  const isSlow = useIsTakingLong(isStartingDemo, SLOW_DEMO_MS);

  return (
    <>
      <div className="mt-8 flex flex-col gap-3 sm:flex-row">
        <Button
          type="button"
          size="xl"
          isLoading={isStartingDemo}
          onClick={() => demo.mutate()}
        >
          Try the demo
        </Button>

        <Link
          href="/register"
          className={cn(
            buttonVariants({ variant: "outline", size: "xl" }),
            ON_DARK_OUTLINE_CLASS,
          )}
        >
          Start a company
        </Link>

        <Link
          href="/login"
          className={cn(
            buttonVariants({ variant: "outline", size: "xl" }),
            ON_DARK_OUTLINE_CLASS,
          )}
        >
          Sign in
        </Link>
      </div>

      {isSlow && (
        <SlowStartNotice
          surface="dark"
          title="Building your demo company…"
          className="mt-4 max-w-md"
        >
          After a quiet spell the server needs up to a minute to wake.
        </SlowStartNotice>
      )}

      {demo.isError && (
        <p
          role="alert"
          className="mt-4 flex items-start gap-2 text-sm text-background"
        >
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {demoErrorMessage(demo.error)}
        </p>
      )}

      <p className="mt-5 text-sm text-brand-mist">
        The demo is a company of your own, with months of sample data to look
        through as its owner, a manager or an employee. It is deleted after a
        day.
      </p>

      <p className="mt-3 flex items-center gap-2 text-sm text-brand-mist">
        <Mail className="size-4 shrink-0" aria-hidden="true" />
        Joining a company? Use the link in your invitation email.
      </p>
    </>
  );
};
