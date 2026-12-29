"use client";

import { JsonCodeBlock } from "@/components/json-code-block";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { HarnessIcons } from "./harness-icons";
import type { MyAiServer } from "./my-ai.query";
import { inlineValuesLine, serverAddress, sourceLine } from "./my-ai.utils";

/** One server: every place it was found in, and its config without values. */
export function ServerSheet({
  server,
  onClose,
}: {
  server: MyAiServer | null;
  onClose: () => void;
}) {
  const inlineValues = server && inlineValuesLine(server);
  return (
    <Sheet open={server !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full sm:max-w-xl">
        {server && (
          <>
            <SheetHeader>
              <SheetTitle>{server.name}</SheetTitle>
              <SheetDescription className="line-clamp-2 break-all">
                {serverAddress(server)}
              </SheetDescription>
            </SheetHeader>
            <div className="space-y-6 px-4 pb-4">
              <section>
                <h3 className="text-sm font-medium">Found in</h3>
                <ul className="mt-2 space-y-2 text-sm">
                  {server.sources.map((source) => (
                    <li
                      key={`${source.harness}:${source.scope}:${source.scopeRef}:${source.name}`}
                      className="flex min-w-0 items-center gap-2.5"
                    >
                      <HarnessIcons ids={[source.harness]} />
                      <span className="min-w-0 break-words">
                        {sourceLine(source)}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
              <section>
                <h3 className="text-sm font-medium">Config</h3>
                {inlineValues && (
                  <p className="mt-1 text-sm text-muted-foreground">
                    {inlineValues}
                  </p>
                )}
                <JsonCodeBlock value={server.config} />
              </section>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
