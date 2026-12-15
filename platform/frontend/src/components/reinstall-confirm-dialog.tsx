"use client";

import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";

/**
 * The confirmation a save asks for when it would cascade to installed
 * servers. It opens over the host form, which stays as it was underneath.
 *
 * `mode` mirrors the backend cascade path: "manual" sets
 * `reinstallRequired: true` (servers stay on old config until the user
 * clicks Reinstall on each); "auto" fires a background reinstall now
 * (pods briefly restart); "rename" is a pure DB cascade (tools renamed
 * in place, nothing restarts — but connected MCP clients must reload
 * their tool list). Title, body, and CTA all align to the path.
 *
 * Render it outside the host's `<form>`: a submit inside a portal still
 * bubbles through the React tree, and would submit the host form again.
 */
export function ReinstallConfirmDialog({
  mode,
  renamed = false,
  newName,
  isMultitenant = false,
  affectedServerCount,
  isSubmitting,
  onCancel,
  onConfirm,
}: {
  mode: "manual" | "auto" | "rename";
  /** A name change rides along with a manual/auto cascade — append the
   *  MCP-client tool-list reload warning to that mode's body. */
  renamed?: boolean;
  /** The new catalog name, for concrete `<newname>__…` tool-prefix copy. */
  newName?: string;
  isMultitenant?: boolean;
  affectedServerCount: number;
  isSubmitting: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const isPlural = !isMultitenant && affectedServerCount > 1;
  const installNoun = `install${isPlural ? "s" : ""}`;

  // Same per-character sanitization as ToolModel.slugifyName's prefix, so
  // the copy shows the exact prefix the renamed tools will carry.
  const toolPrefix = newName
    ?.toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_-]/g, "");

  const title =
    mode === "rename"
      ? "Rename server — connected MCP clients must reload"
      : mode === "manual"
        ? isMultitenant
          ? "Save change — shared deployment will need a Reinstall"
          : `Save change — ${affectedServerCount} ${installNoun} will need a Reinstall`
        : isMultitenant
          ? "Restart the shared deployment now?"
          : `Restart ${affectedServerCount} ${installNoun} now?`;

  const confirmLabel =
    mode === "rename"
      ? "Save and rename"
      : mode === "manual"
        ? "Save change"
        : "Save and restart";

  const clientReloadWarning = (
    <>
      Connected MCP clients must reload their tool list, or calls using the old
      tool names will fail.
    </>
  );

  const body =
    mode === "rename" ? (
      <>
        Tools become <strong>{toolPrefix || "the new name"}__…</strong>{" "}
        immediately; no server restarts. {clientReloadWarning}
      </>
    ) : mode === "manual" ? (
      // Manual mode covers both a plain runtime-config edit on a
      // single-tenant server and a change that needs a new value, so the
      // copy must not assume there is a value to provide.
      isMultitenant ? (
        <>
          The deployment keeps running on the old config until someone clicks{" "}
          <strong>Reinstall</strong>, which asks for any new values the change
          needs.
        </>
      ) : (
        <>
          The {installNoun} {isPlural ? "keep" : "keeps"} running on the old
          config until someone clicks <strong>Reinstall</strong>
          {isPlural ? <span>{" on each"}</span> : null}
          <span>{", which asks for any new values the change needs."}</span>
        </>
      )
    ) : (
      <>
        {isPlural ? "Each will" : "It'll"} briefly go offline, then come back on
        the new config. You don't need to do anything else.
      </>
    );

  // A rename composed with a manual/auto cascade still renames every tool.
  const renameNote =
    renamed && mode !== "rename" ? (
      <>
        {" "}
        Tools are also renamed
        {toolPrefix ? (
          <>
            {" "}
            to <strong>{toolPrefix}__…</strong>
          </>
        ) : null}
        . {clientReloadWarning}
      </>
    ) : null;

  return (
    <DeleteConfirmDialog
      open
      // Closing it any way is Cancel; a save under way is not interrupted.
      onOpenChange={(open) => {
        if (!open && !isSubmitting) onCancel();
      }}
      title={title}
      description={
        <>
          {body}
          {renameNote}
        </>
      }
      isPending={isSubmitting}
      onConfirm={onConfirm}
      confirmLabel={confirmLabel}
      pendingLabel="Saving…"
      confirmVariant="default"
    />
  );
}
