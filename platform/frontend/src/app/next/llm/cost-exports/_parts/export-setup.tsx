"use client";

import { CalendarClock, Database, FileSpreadsheet } from "lucide-react";
import type { ConfigureStep } from "@/app/llm/(costs)/cost-exports/_parts/configure-step";
import {
  SAMPLE_COLUMNS,
  SAMPLE_EXPORT,
  SAMPLE_ROWS,
} from "@/app/llm/(costs)/cost-exports/_parts/cost-exports-first-use";
import { exampleObjectKey } from "@/app/llm/(costs)/cost-exports/_parts/use-cost-export-form";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { Section } from "@/components/kit/section";
import { SetupSteps } from "@/components/kit/setup-steps";
import {
  Table,
  TableBody,
  TableCard,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { useAppName } from "@/lib/hooks/use-app-name";

/**
 * The page before its first cost export: the steps left (a blob provider
 * to write to, then the export), and a sample of the file it writes. A
 * reader who can't set one up is told who can.
 */
export function ExportSetup({
  step,
  onAddProvider,
  onSchedule,
}: {
  step: ConfigureStep;
  onAddProvider: () => void;
  onSchedule: () => void;
}) {
  const appName = useAppName();
  if (step === "loading") return null;
  if (step === "cannot-schedule") {
    return (
      <EmptyCard
        icon={FileSpreadsheet}
        title="No cost exports yet"
        description="Your admins haven't set up an export yet."
      />
    );
  }
  const hasProvider = step === "schedule";
  return (
    <>
      <SetupSteps
        steps={[
          {
            id: "provider",
            icon: <Database aria-hidden />,
            title: "Add a blob provider",
            description: "The bucket the cost and usage files are written to.",
            done: hasProvider,
            manageHref: "/settings/blob-providers",
            action: (variant) =>
              step === "needs-provider" ? (
                <span className="text-sm text-muted-foreground">
                  Ask an admin to add one
                </span>
              ) : (
                <Button type="button" variant={variant} onClick={onAddProvider}>
                  Add blob provider
                </Button>
              ),
          },
          {
            id: "schedule",
            icon: <CalendarClock aria-hidden />,
            title: "Schedule an export",
            description: `${appName} writes LLM cost and usage in FOCUS, the format AWS, Azure and Google Cloud bills use, every hour or day.`,
            done: false,
            action: (variant) => (
              <Button type="button" variant={variant} onClick={onSchedule}>
                Schedule export
              </Button>
            ),
          },
        ]}
      />
      <Section title="Example file">
        <TableCard>
          <p className="border-b px-3 py-3 font-mono text-xs break-all text-muted-foreground">
            {exampleObjectKey(SAMPLE_EXPORT)}
          </p>
          <Table aria-label="Example of an exported file">
            <TableHeader>
              {SAMPLE_COLUMNS.map((column) => (
                <Th
                  key={column.focus}
                  align={column.numeric ? "end" : "start"}
                  className="h-auto py-2"
                >
                  <span className="block font-mono text-xs text-foreground">
                    {column.focus}
                  </span>
                  <span className="block text-xs font-normal">
                    {column.meaning}
                  </span>
                </Th>
              ))}
            </TableHeader>
            <TableBody>
              {SAMPLE_ROWS.map((row) => (
                <Tr key={`${row.team}-${row.agent}`}>
                  <Td>{row.team}</Td>
                  <Td>{row.agent}</Td>
                  <Td className="font-mono text-xs">{row.model}</Td>
                  <Td align="end">{row.billedCost}</Td>
                </Tr>
              ))}
            </TableBody>
          </Table>
        </TableCard>
      </Section>
    </>
  );
}
