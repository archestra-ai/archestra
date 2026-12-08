import { InlineCode } from "./channel-layout";

export function CredentialField({
  label,
  value,
  optional,
}: {
  label: string;
  value?: string;
  optional?: boolean;
}) {
  return (
    <div className="flex items-center gap-0.5">
      <span className="text-muted-foreground text-xs whitespace-nowrap">
        {label}
        {optional && <span> (optional)</span>}:
      </span>
      <InlineCode>{value || "Not set"}</InlineCode>
    </div>
  );
}
