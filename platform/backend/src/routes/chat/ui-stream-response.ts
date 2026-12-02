import {
  ApiError,
  ChatErrorCode,
  type ChatErrorResponse,
} from "@archestra/shared";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import type { FastifyReply } from "fastify";
import type { EncryptedChatAuditContext } from "@/content-encryption/encrypted-chat";
import logger from "@/logging";
import {
  ActiveChatRunPersistenceError,
  ActiveChatRunShutdownError,
  activeChatRunService,
} from "@/services/active-chat-run";
import { withChatHeartbeats } from "./heartbeat-stream";

/**
 * Send a UI-message stream as the chat response while draining a copy into the
 * active-run event log. The response body's CLOSE (not its bytes — they stream
 * through unchanged) is held until the active-run row is marked terminal.
 * Without this, a client that fires its next message the instant this response
 * ends races the async drain and 409s against a row still flagged running.
 */
export async function sendGatedUiMessageStreamResponse(params: {
  reply: FastifyReply;
  stream: ReadableStream<UIMessageChunk>;
  runId: string;
  conversationId: string;
  abortController: AbortController;
  /** EncryptedChat: suppress replay payload persistence (plaintext chunks). */
  encryptedChatAudit?: EncryptedChatAuditContext | null;
  suppressEventPayloads?: boolean;
  getTerminalStatus: () => Promise<{
    status: "completed" | "failed" | "cancelled";
    error?: string | null;
  }>;
}): Promise<FastifyReply> {
  const { reply, runId, conversationId, abortController, getTerminalStatus } =
    params;

  // Model usage can resolve before the UI stream finishes persisting messages.
  // Keep heartbeats alive through that work, and persist them for reconnects.
  const [responseStream, persistenceStream] = withChatHeartbeats(
    params.stream,
  ).tee();
  const { terminalReady } = activeChatRunService.drainStreamToEvents({
    runId,
    conversationId,
    stream: persistenceStream,
    abortController,
    getTerminalStatus,
    encryptedChatAudit: params.encryptedChatAudit ?? null,
    suppressEventPayloads: params.suppressEventPayloads ?? false,
  });

  const response = createUIMessageStreamResponse({
    headers: {
      // Prevent compression middleware from buffering the stream
      // See: https://ai-sdk.dev/docs/troubleshooting/streaming-not-working-when-proxied
      "Content-Encoding": "none",
    },
    stream: responseStream.pipeThrough(
      new TransformStream<UIMessageChunk, UIMessageChunk>({
        async flush(controller) {
          await settled(terminalReady);
          // Read after the drain settles: its last flush can fail after the
          // model stream has already finished.
          const reason = abortController.signal.reason;
          if (reason instanceof ActiveChatRunPersistenceError) {
            controller.enqueue({ type: "error", errorText: reason.message });
          }
          // A retryable network error, so the client re-sends the turn and
          // lands on a replica that is not shutting down.
          if (reason instanceof ActiveChatRunShutdownError) {
            controller.enqueue({
              type: "error",
              errorText: JSON.stringify({
                code: ChatErrorCode.NetworkError,
                message: reason.message,
                isRetryable: true,
              } satisfies ChatErrorResponse),
            });
          }
        },
      }),
    ),
  });

  // Log response headers for debugging
  logger.info(
    {
      conversationId,
      headers: Object.fromEntries(response.headers.entries()),
      hasBody: !!response.body,
    },
    "Streaming chat response",
  );

  // Copy headers from Response to Fastify reply
  for (const [key, value] of response.headers.entries()) {
    reply.header(key, value);
  }

  if (!response.body) {
    throw new ApiError(400, "No response body");
  }
  // oxlint-disable-next-line typescript/no-explicit-any -- Fastify reply.send accepts ReadableStream but TypeScript requires explicit cast
  return reply.send(response.body as any);
}

async function settled(terminalReady: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      terminalReady,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, TERMINAL_CLOSE_GATE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

// Upper bound on how long the response body's close waits for the active-run row
// to be marked terminal. Terminalization is normally tens of milliseconds; this
// cap keeps a wedged DB or notifier after stream-end from hanging the client EOF
// indefinitely. Past it we release EOF and fall back to the pre-existing 409
// window (which the stale reaper still cleans up).
const TERMINAL_CLOSE_GATE_TIMEOUT_MS = 10_000;
