import type { ReactNode } from "react";
import { Hourglass } from "lucide-react";

import { cn } from "@/lib/utils/cn";

type Surface = "dark" | "light";

const SURFACE_CLASSES: Record<
  Surface,
  { box: string; icon: string; title: string; detail: string }
> = {
  // The landing's hero.
  dark: {
    box: "border-background/20 bg-background/10",
    icon: "text-brand-mist",
    title: "text-background",
    detail: "text-brand-mist",
  },
  // A card, such as the sign-in form.
  light: {
    box: "border-brand/20 bg-brand-subtle",
    icon: "text-brand",
    title: "text-foreground",
    detail: "text-muted-foreground",
  },
};

interface SlowStartNoticeProps {
  title: string;
  children: ReactNode;
  surface: Surface;
  className?: string;
}

/**
 * Shown while a request waits on a backend that is still waking, so the wait
 * reads as expected rather than as a page that hangs.
 */
export const SlowStartNotice = ({
  title,
  children,
  surface,
  className,
}: SlowStartNoticeProps) => {
  const classes = SURFACE_CLASSES[surface];

  return (
    <div
      role="status"
      className={cn(
        "flex items-start gap-3 rounded-lg border px-4 py-3 text-sm",
        classes.box,
        className,
      )}
    >
      <Hourglass
        className={cn("mt-0.5 size-4 shrink-0", classes.icon)}
        aria-hidden="true"
      />
      <div>
        <p className={cn("font-semibold", classes.title)}>{title}</p>
        <p className={cn("mt-0.5", classes.detail)}>{children}</p>
      </div>
    </div>
  );
};
