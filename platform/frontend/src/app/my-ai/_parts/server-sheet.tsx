"use client";

import { JsonCodeBlock } from "@/components/json-code-block";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useAppName } from "@/lib/hooks/use-app-name";
import type { MyAiServer } from "./my-ai.query";
import { serverOutcome } from "./my-ai.utils";

/** What happens to one server, and its config as the deployment keeps it. */
export function ServerSheet({
  server,
  onClose,
}: {
  server: MyAiServer | null;
  onClose: () => void;
}) {
  const appName = useAppName();
  return (
    <Sheet open={server !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full sm:max-w-xl">
        {server && (
          <>
            <SheetHeader>
              <SheetTitle>{server.name}</SheetTitle>
              <SheetDescription>
                {serverOutcome(server, appName)}
              </SheetDescription>
            </SheetHeader>
            <div className="px-4 pb-4">
              <JsonCodeBlock value={server.config} />
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
