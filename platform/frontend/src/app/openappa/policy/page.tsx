import { useSearchParams } from "@/lib/navigation";
import { PolicyPage } from "./page.client";

export default function OpenAppaPolicyPage() {
  const searchParams = useSearchParams();
  const focusLine = Number(searchParams.get("line"));
  return (
    <PolicyPage
      sourceEntry={searchParams.get("entry") ?? undefined}
      focusLine={
        Number.isSafeInteger(focusLine) && focusLine > 0 ? focusLine : undefined
      }
    />
  );
}
