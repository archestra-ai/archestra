import type { UIMessage } from "ai";
import type { A2ATaskDeliveredFile } from "@/models/a2a/task-file";
import type { A2AProtocolPart } from "./a2a-protocol";

/** The final response excludes commentary from earlier tool execution steps. */
export function extractProtocolPartsFromUIMessage(
  message: UIMessage,
): A2AProtocolPart[] {
  const lastStep = message.parts.findLastIndex(
    (part) => part.type === "step-start",
  );
  return message.parts
    .slice(Math.max(0, lastStep))
    .flatMap((part) => (part.type === "text" ? [{ text: part.text }] : []));
}

/**
 * File parts (A2A v1.0 `Part` with `url`, `filename`, `mediaType`) for the
 * files a task produced. Each points at the task's file download route rather
 * than carrying `raw` bytes: the artifact is replayed in full on every
 * `SubscribeToTask` and stored in the task's event log, so a reference keeps
 * both small. The URL takes the same bearer credential as the agent's
 * JSON-RPC endpoint.
 */
export function buildTaskFileParts(params: {
  /** Where the A2A endpoints are served, e.g. `https://host/v2/a2a`. */
  endpointUrl: string;
  agentId: string | null;
  taskId: string;
  files: A2ATaskDeliveredFile[];
}): A2AProtocolPart[] {
  if (!params.agentId) return [];
  const base = `${params.endpointUrl.replace(/\/$/, "")}/${params.agentId}/tasks/${params.taskId}/files`;
  return params.files.map((file) => ({
    url: `${base}/${file.fileId}`,
    filename: file.filename,
    mediaType: file.mimeType,
  }));
}
