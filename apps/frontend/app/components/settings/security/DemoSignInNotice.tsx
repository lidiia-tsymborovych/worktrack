import { KeyRound } from "lucide-react";

import { Card, CardHeader } from "@/components/ui/card";

/** In a demo company, in place of the password and Google settings. */
export const DemoSignInNotice = () => (
  <Card>
    <CardHeader
      icon={KeyRound}
      title="Sign-in"
      description="Passwords and Google sign-in are off in the demo. Its people are reached through the demo itself: use View as at the top of the page to switch between them."
    />
  </Card>
);
