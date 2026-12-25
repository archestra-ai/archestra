import type { RuntimeCredentialDefinition } from "@/lib/runtime-credentials.query";

export function RuntimeCredentialDescription({
  definition,
  className = "mt-1",
}: {
  definition: Pick<RuntimeCredentialDefinition, "key" | "description">;
  className?: string;
}) {
  if (definition.key === "claude-code") {
    return (
      <p
        className={`${className} whitespace-pre-line text-xs text-muted-foreground`}
      >
        Use a personal subscription token created with{" "}
        <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em] text-foreground">
          claude setup-token
        </code>
        .
      </p>
    );
  }

  if (!definition.description.trim()) return null;
  return (
    <p
      className={`${className} whitespace-pre-line text-xs text-muted-foreground`}
    >
      {definition.description}
    </p>
  );
}
