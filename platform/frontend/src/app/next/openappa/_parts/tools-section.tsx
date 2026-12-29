"use client";

import {
  ArrowUpRight,
  Asterisk,
  BatteryCharging,
  FileCode2,
  MessageCirclePlus,
} from "lucide-react";
import { useState } from "react";
import { batteryDisplayName } from "@/app/openappa/_parts/battery-display-name";
import { BATTERY_STATUS } from "@/app/openappa/_parts/battery-status";
import { policyLineHref } from "@/app/openappa/_parts/policy-line-href";
import { Button } from "@/components/kit/button";
import { Chip } from "@/components/kit/chip";
import {
  FilterBar,
  type FilterCategory,
  FilterSingleChoice,
} from "@/components/kit/filter-bar";
import { LoadError } from "@/components/kit/load-error";
import { Pagination } from "@/components/kit/pagination";
import { Section } from "@/components/kit/section";
import { Skeleton } from "@/components/kit/skeleton";
import {
  TABLE_ROW_ACTION_CLASS,
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  Td,
  Th,
  Tr,
} from "@/components/kit/table";
import { Truncate } from "@/components/kit/truncate";
import Link from "@/components/link";
import type { OpenAppaLaunchTarget } from "@/lib/openappa-chat-prompts";
import {
  type CoverageTool,
  type CoverageToolsParams,
  useCoverageTools,
} from "@/lib/openappa-coverage.query";
import { cn } from "@/lib/utils/tailwind";
import { ChatButton } from "./chat-button";

const ALL = "all";

/** The coverage filter: a kind of rule, or one battery's rules. */
const COVERAGE_LABELS: Record<string, string> = {
  [ALL]: "All coverage",
  root: "Custom rule",
  battery: "Battery rule",
  catchall: "Catch-all rule",
  not_covered: "No rule",
};

const COLUMN = {
  coverage: "hidden w-64 @xl:table-cell",
  actions: "w-28",
} as const;

/** One MCP server's tools, each with the rule that judges it. */
export function ToolsSection({
  catalogId,
  target,
}: {
  catalogId: string;
  target: OpenAppaLaunchTarget;
}) {
  const [search, setSearch] = useState("");
  const [coverage, setCoverage] = useState(ALL);
  const [page, setPage] = useState({ pageIndex: 0, pageSize: 10 });
  const battery = coverage.startsWith("battery:")
    ? coverage.slice("battery:".length)
    : undefined;
  const tools = useCoverageTools({
    catalogId,
    search: search || undefined,
    governedBy: battery
      ? "battery"
      : coverage === ALL
        ? undefined
        : (coverage as CoverageToolsParams["governedBy"]),
    battery,
    limit: page.pageSize,
    offset: page.pageIndex * page.pageSize,
  });
  const first = () => setPage((current) => ({ ...current, pageIndex: 0 }));
  const rows = tools.data?.data ?? [];
  const loading = tools.isPending;
  const filtered = !!search || coverage !== ALL;
  const options = [
    ...Object.entries(COVERAGE_LABELS)
      .filter(([value]) => value !== "catchall" && value !== "not_covered")
      .map(([value, label]) => ({ value, label })),
    ...(tools.data?.batteries ?? []).map((name) => ({
      value: `battery:${name}`,
      label: `${batteryDisplayName(name)} battery`,
    })),
    { value: "catchall", label: COVERAGE_LABELS.catchall },
    { value: "not_covered", label: COVERAGE_LABELS.not_covered },
  ];
  const coverageCategory: FilterCategory = {
    id: "coverage",
    label: "Coverage",
    summary:
      options.find((option) => option.value === coverage)?.label ??
      COVERAGE_LABELS[ALL],
    active: coverage !== ALL,
    onClear: () => {
      setCoverage(ALL);
      first();
    },
    panel: (
      <FilterSingleChoice
        options={options}
        value={coverage}
        onChange={(value) => {
          setCoverage(value);
          first();
        }}
      />
    ),
  };

  return (
    <Section title="Tools">
      <FilterBar
        search={{
          value: search,
          onChange: (value) => {
            setSearch(value);
            first();
          },
          placeholder: "Search tools",
          loading: tools.isFetching,
        }}
        categories={[coverageCategory]}
      />
      {tools.isLoadingError ? (
        <LoadError
          title="Couldn't load the tools"
          error={tools.error}
          onRetry={() => void tools.refetch()}
        />
      ) : (
        <TableCard>
          {(loading || rows.length > 0) && (
            <Table>
              <TableHeader>
                <Th>Tool</Th>
                <Th className={COLUMN.coverage}>Coverage</Th>
                <Th className={COLUMN.actions}>
                  <span className="sr-only">Actions</span>
                </Th>
              </TableHeader>
              <TableBody>
                {loading
                  ? [0, 1, 2].map((index) => (
                      <Tr key={index}>
                        <Td colSpan={3}>
                          <Skeleton className="h-5 w-1/2" />
                        </Td>
                      </Tr>
                    ))
                  : rows.map((tool, index) => (
                      <Tr key={toolRowId(tool, index)}>
                        <Td className="py-2">
                          <ToolName tool={tool} />
                          {/* Narrow, the coverage goes under the name. */}
                          <div className="mt-1 @xl:hidden">
                            <ToolCoverage tool={tool} />
                          </div>
                        </Td>
                        <Td className={cn(COLUMN.coverage, "py-2")}>
                          <ToolCoverage tool={tool} />
                        </Td>
                        <Td actions className={COLUMN.actions}>
                          <div
                            className={cn(
                              "flex justify-end",
                              TABLE_ROW_ACTION_CLASS,
                            )}
                          >
                            <ChatButton
                              size="sm"
                              subject={{
                                kind: "prompt",
                                promptKey: "improveCoverage",
                                target: { ...target, tool: tool.name },
                              }}
                              permissions={{ mcpRegistry: ["read"] }}
                              aria-label={`Improve in chat: ${tool.name}`}
                            >
                              <MessageCirclePlus aria-hidden />
                              <span>Improve</span>
                            </ChatButton>
                          </div>
                        </Td>
                      </Tr>
                    ))}
              </TableBody>
            </Table>
          )}
          {!loading && rows.length === 0 && (
            <TableEmpty
              title={filtered ? "No tool matches" : "No tools yet"}
              description={
                filtered
                  ? "Try another search or filter."
                  : "Tools show here once they're synced."
              }
              action={
                filtered && (
                  <Button
                    type="button"
                    onClick={() => {
                      setSearch("");
                      setCoverage(ALL);
                      first();
                    }}
                  >
                    Clear filters
                  </Button>
                )
              }
            />
          )}
          <Pagination
            total={tools.data?.pagination.total ?? 0}
            pageIndex={page.pageIndex}
            pageSize={page.pageSize}
            onChange={setPage}
            noun="tools"
          />
        </TableCard>
      )}
    </Section>
  );
}

/** Every policy row its own key, repeated selectors included. */
function toolRowId(tool: CoverageTool, index: number): string {
  return JSON.stringify([
    tool.toolId,
    tool.rule?.source ?? tool.policySource,
    tool.rule?.batteryEntry,
    tool.rule?.line,
    tool.rule?.selector,
    index,
  ]);
}

function ToolName({ tool }: { tool: CoverageTool }) {
  return (
    <div className="flex min-w-0 flex-col font-mono text-sm">
      <Truncate className="text-strong">{tool.name}</Truncate>
      {tool.rule?.selector && (
        <Truncate className="text-xs text-muted-foreground">{`when ${tool.rule.selector}`}</Truncate>
      )}
    </div>
  );
}

/** The rule that judges the tool, linked to its line while it runs. */
function ToolCoverage({ tool }: { tool: CoverageTool }) {
  if (tool.policySource === "not_covered" || tool.rule?.source === "catchall") {
    const line = tool.rule?.line ?? tool.fallbackLine;
    const none = tool.policySource === "not_covered";
    return (
      <RuleLine
        icon={<Asterisk aria-hidden />}
        label={none ? "No rule" : "Catch-all rule"}
        href={line ? policyLineHref({ entry: null, line }) : undefined}
        note={[
          none
            ? tool.rule?.annotator === "noop"
              ? "allowed without restrictions"
              : "no matching rule"
            : (tool.rule?.annotator ?? "static rule"),
          tool.rule && !tool.enforced ? "not enforced" : null,
        ]}
      />
    );
  }
  if (!tool.rule) return null;
  // A rule links to its line only while it runs.
  const href =
    tool.rule.source === "battery" && tool.rule.batteryEntry && tool.enforced
      ? policyLineHref({ entry: tool.rule.batteryEntry, line: tool.rule.line })
      : tool.rule.source === "root" && tool.enforced
        ? policyLineHref({ entry: null, line: tool.rule.line })
        : undefined;
  if (tool.rule.source === "root")
    return (
      <RuleLine
        icon={<FileCode2 aria-hidden />}
        label="Custom rule"
        href={href}
        note={[tool.enforced ? null : "not enforced"]}
      />
    );
  const severity =
    BATTERY_STATUS[tool.rule.batteryStatus ?? "refused"].severity;
  return (
    <RuleLine
      icon={<BatteryCharging aria-hidden />}
      label={batteryDisplayName(tool.rule.battery ?? "")}
      tone={
        severity === "critical"
          ? "destructive"
          : severity === "warning"
            ? "warning"
            : "neutral"
      }
      href={href}
      note={[tool.enforced ? null : "not enforced"]}
    />
  );
}

function RuleLine({
  icon,
  label,
  href,
  tone = "neutral",
  note,
}: {
  icon: React.ReactNode;
  label: string;
  href?: string;
  tone?: "neutral" | "warning" | "destructive";
  note: (string | null)[];
}) {
  const chip = (
    <Chip tone={tone} icon={icon}>
      <span className="inline-flex items-center gap-1 align-middle">
        <span>{label}</span>
        {href && <ArrowUpRight aria-hidden className="size-3.5 opacity-60" />}
      </span>
    </Chip>
  );
  const words = note.filter(Boolean).join(", ");
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {href ? (
        <Link href={href} aria-label={`View source for ${label}`}>
          {chip}
        </Link>
      ) : (
        chip
      )}
      {words && <span className="text-xs text-muted-foreground">{words}</span>}
    </div>
  );
}
