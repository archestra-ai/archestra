"use client";

import { Download } from "lucide-react";
import Link from "@/components/link";
import { Button } from "@/components/ui/button";

/** Before the app on the reader's computer has reported: the way to it. */
export function NothingReported() {
  return (
    <section className="rounded-2xl border bg-card p-6 shadow-xs md:p-10">
      <h2 className="text-lg font-semibold">No computer has reported yet</h2>
      <div className="mt-6">
        <Button asChild>
          <Link href="/connection">
            <Download />
            <span>Get the app</span>
          </Link>
        </Button>
      </div>
      <p className="mt-3 text-sm text-muted-foreground">
        <span>Already have it? Run </span>
        <code className="font-mono">archestra login</code>
        <span>.</span>
      </p>
    </section>
  );
}
