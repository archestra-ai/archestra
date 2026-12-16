import { Writable } from "node:stream";
import { AgentRunReadableTranscriptSchema } from "@archestra/shared";
import config from "@/config";
import logger from "@/logging";
import type { AgentRunRecord } from "@/types";
import type { AgentRuntimeBackendDriver } from "./backends";
import {
  AGENT_RUNTIME_READABLE_TRANSCRIPT_MAX_BYTES,
  AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_END,
  AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_START,
} from "./runtime-contract";

export const RETAINED_LOG_BYTES = 1024 * 1024;

/**
 * Captures live Agent Runtime output and replaces it with an authoritative snapshot
 * before the runtime is torn down.
 */
export class AgentRuntimeOutputCapture {
  private fullTranscript: FullTranscriptCapture;
  private liveProtocol: AgentRuntimeOutputProtocolParser;
  private retainedLogsValue = new LogTail();
  private readableTranscriptValue: string | null = null;
  private recoveredSnapshot = false;
  private streamedPreviewBytes = 0;

  constructor(
    private readonly params: {
      backend: Pick<
        AgentRuntimeBackendDriver,
        "streamOutput" | "snapshotOutput"
      >;
      session: AgentRunRecord;
      /** A bounded startup preview, for A2A artifact deltas. */
      onTextDelta?: (delta: string) => void;
      /** Every terminal byte, for a live viewer of the run's output. */
      onTerminalOutput?: (chunk: string) => void;
      maxTranscriptBytes?: number;
      throwOnStreamError?: boolean;
      throwOnSnapshotError?: boolean;
    },
  ) {
    this.fullTranscript = new FullTranscriptCapture(
      params.maxTranscriptBytes ?? config.agentRuntime.transcriptMaxBytes,
    );
    this.liveProtocol = new AgentRuntimeOutputProtocolParser();
  }

  get transcript(): string {
    return this.fullTranscript.value ?? this.retainedLogsValue.value;
  }

  get completeTranscript(): string | null {
    return this.fullTranscript.value;
  }

  get observedTranscriptBytes(): number {
    return this.fullTranscript.observedBytes;
  }

  get retainedLogs(): string {
    return this.retainedLogsValue.value;
  }

  get readableTranscript(): string | null {
    return this.readableTranscriptValue;
  }

  /** Follow output for live progress. A dropped stream does not end the run. */
  follow(abortSignal?: AbortSignal, lines?: number): Promise<void> {
    const destination = this.createDestination({
      onChunk: (chunk) => {
        this.appendLiveChunk(chunk);
      },
      onFinal: () => this.finishLiveProtocol(),
    });

    return new Promise<void>((resolve, reject) => {
      destination.on("finish", resolve);
      destination.on("close", resolve);
      destination.on("error", resolve);
      this.params.backend
        .streamOutput({
          session: this.params.session,
          destination,
          lines,
          abortSignal,
        })
        .catch((error) => {
          if (this.params.throwOnStreamError) {
            reject(error);
            destination.destroy();
            return;
          }
          logger.warn(
            { error, sessionId: this.params.session.id },
            "Could not follow Agent Runtime logs; the task continues without streamed output",
          );
          destination.destroy();
          resolve();
        });
    });
  }

  /**
   * Replace partial live output with the backend's complete retained snapshot.
   * The live capture remains as a fallback when the final read is unavailable.
   */
  async recoverSnapshot(abortSignal?: AbortSignal): Promise<void> {
    const snapshot = new FullTranscriptCapture(
      this.params.maxTranscriptBytes ?? config.agentRuntime.transcriptMaxBytes,
    );
    const protocol = new AgentRuntimeOutputProtocolParser();
    const snapshotLogs = new LogTail();
    let receivedSnapshot = false;
    const destination = this.createDestination({
      onChunk: (chunk) => {
        receivedSnapshot = true;
        const terminalChunk = protocol.append(chunk);
        snapshot.append(terminalChunk);
        snapshotLogs.append(terminalChunk);
      },
      onFinal: () => {
        const terminalChunk = protocol.finish();
        snapshot.append(terminalChunk);
        snapshotLogs.append(terminalChunk);
      },
    });

    try {
      await this.params.backend.snapshotOutput({
        session: this.params.session,
        destination,
        abortSignal,
      });
    } catch (error) {
      if (this.params.throwOnSnapshotError) throw error;
      logger.warn(
        { error, sessionId: this.params.session.id },
        "Could not recover the final Agent Runtime output snapshot; retaining streamed output",
      );
      return;
    }

    if (!receivedSnapshot) return;
    this.recoveredSnapshot = true;
    this.fullTranscript = snapshot;
    this.retainedLogsValue = snapshotLogs;
    this.readableTranscriptValue = protocol.readableTranscript;
  }

  private appendLiveChunk(chunk: string): void {
    if (this.recoveredSnapshot) return;
    this.appendLiveTerminalChunk(this.liveProtocol.append(chunk));
    this.readableTranscriptValue = this.liveProtocol.readableTranscript;
  }

  private createDestination(params: {
    onChunk: (chunk: string) => void;
    onFinal?: () => void;
  }): Writable {
    let finalized = false;
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      params.onFinal?.();
    };
    const destination = new Writable({
      write(chunk, _encoding, callback) {
        params.onChunk(chunk.toString("utf8"));
        callback();
      },
      final(callback) {
        finalize();
        callback();
      },
    });
    destination.on("close", finalize);
    return destination;
  }

  private appendLiveTerminalChunk(chunk: string): void {
    if (!chunk) return;
    this.fullTranscript.append(chunk);
    this.retainedLogsValue.append(chunk);
    this.params.onTerminalOutput?.(chunk);
    // The terminal has its own live stream and retained transcript. A2A deltas
    // repeatedly rewrite the response artifact; forwarding every TUI repaint
    // builds a database queue that can outlive the completed runtime by minutes.
    // Keep a bounded startup preview. Task settlement supplies the final answer.
    const remaining = STREAMED_PREVIEW_BYTES - this.streamedPreviewBytes;
    if (remaining > 0 && this.params.onTextDelta) {
      const bytes = Buffer.from(chunk);
      let end = Math.min(bytes.length, remaining);
      // Do not emit half of a UTF-8 code point at the preview boundary.
      if (end < bytes.length) {
        while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
      }
      const preview = bytes.subarray(0, end).toString("utf8");
      this.streamedPreviewBytes += Math.min(bytes.length, remaining);
      if (preview) this.params.onTextDelta(preview);
    }
  }

  private finishLiveProtocol(): void {
    if (this.recoveredSnapshot) return;
    this.appendLiveTerminalChunk(this.liveProtocol.finish());
    this.readableTranscriptValue = this.liveProtocol.readableTranscript;
  }
}

// ===================== internals =====================

const STREAMED_PREVIEW_BYTES = 64 * 1024;

class AgentRuntimeOutputProtocolParser {
  private mode: "terminal" | "readable" = "terminal";
  private pending = "";
  private encodedChunks: string[] | null = [];
  private encodedLength = 0;
  readableTranscript: string | null = null;

  append(chunk: string): string {
    this.pending += chunk;
    let terminal = "";

    while (this.pending) {
      const marker =
        this.mode === "terminal"
          ? AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_START
          : AGENT_RUNTIME_READABLE_TRANSCRIPT_PROTOCOL_END;
      const markerIndex = this.pending.indexOf(marker);
      if (markerIndex !== -1) {
        const beforeMarker = this.pending.slice(0, markerIndex);
        if (this.mode === "terminal") {
          terminal += beforeMarker;
          this.mode = "readable";
          this.encodedChunks = [];
          this.encodedLength = 0;
        } else {
          this.appendEncoded(beforeMarker);
          this.finishReadableTranscript();
          this.mode = "terminal";
        }
        this.pending = this.pending.slice(markerIndex + marker.length);
        continue;
      }

      const retainedSuffixLength = matchingMarkerPrefixLength(
        this.pending,
        marker,
      );
      const available = this.pending.slice(
        0,
        this.pending.length - retainedSuffixLength,
      );
      this.pending = this.pending.slice(
        this.pending.length - retainedSuffixLength,
      );
      if (this.mode === "terminal") terminal += available;
      else this.appendEncoded(available);
      break;
    }

    return terminal;
  }

  finish(): string {
    const terminal = this.mode === "terminal" ? this.pending : "";
    this.pending = "";
    this.encodedChunks = null;
    this.encodedLength = 0;
    return terminal;
  }

  private appendEncoded(value: string): void {
    this.encodedLength += value.length;
    if (
      this.encodedLength > MAX_READABLE_TRANSCRIPT_BASE64_BYTES ||
      !this.encodedChunks
    ) {
      this.encodedChunks = null;
      return;
    }
    this.encodedChunks.push(value);
  }

  private finishReadableTranscript(): void {
    if (!this.encodedChunks) return;
    const decoded = Buffer.from(this.encodedChunks.join(""), "base64").toString(
      "utf8",
    );
    if (
      Buffer.byteLength(decoded, "utf8") >
      AGENT_RUNTIME_READABLE_TRANSCRIPT_MAX_BYTES
    ) {
      return;
    }
    const parsed = AgentRunReadableTranscriptSchema.safeParse(
      parseJson(decoded),
    );
    if (parsed.success) {
      this.readableTranscript = JSON.stringify(parsed.data);
    }
  }
}

function matchingMarkerPrefixLength(value: string, marker: string): number {
  const maxLength = Math.min(value.length, marker.length - 1);
  for (let length = maxLength; length > 0; length -= 1) {
    if (value.endsWith(marker.slice(0, length))) return length;
  }
  return 0;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const MAX_READABLE_TRANSCRIPT_BASE64_BYTES =
  Math.ceil(AGENT_RUNTIME_READABLE_TRANSCRIPT_MAX_BYTES / 3) * 4 + 4;

/**
 * Keeps the last RETAINED_LOG_BYTES of output. Appending costs time proportional
 * to the chunk: whole chunks are dropped from the front, and the byte-exact tail
 * is built only when it is read.
 */
class LogTail {
  private chunks: string[] = [];
  private chunkBytes: number[] = [];
  private head = 0;
  private bytes = 0;
  private cached: string | null = "";

  get value(): string {
    if (this.cached !== null) return this.cached;
    const combined = this.chunks.slice(this.head).join("");
    this.cached =
      this.bytes <= RETAINED_LOG_BYTES
        ? combined
        : Buffer.from(combined, "utf8")
            .subarray(-RETAINED_LOG_BYTES)
            .toString("utf8")
            .replace(/^\uFFFD/, "");
    return this.cached;
  }

  append(chunk: string): void {
    if (!chunk) return;
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    this.chunks.push(chunk);
    this.chunkBytes.push(chunkBytes);
    this.bytes += chunkBytes;
    this.cached = null;
    // Drop the oldest chunk while the rest still hold the whole tail.
    while (this.bytes - this.chunkBytes[this.head] >= RETAINED_LOG_BYTES) {
      this.bytes -= this.chunkBytes[this.head];
      this.chunks[this.head] = "";
      this.head += 1;
    }
    if (this.head > 1024 && this.head * 2 > this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.chunkBytes = this.chunkBytes.slice(this.head);
      this.head = 0;
    }
  }
}

class FullTranscriptCapture {
  private chunks: string[] | null = [];
  observedBytes = 0;

  constructor(private readonly maxBytes: number) {}

  get value(): string | null {
    return this.chunks?.join("") ?? null;
  }

  append(chunk: string): void {
    if (!chunk) return;
    this.observedBytes += Buffer.byteLength(chunk, "utf8");
    if (!this.chunks) return;
    if (this.observedBytes > this.maxBytes) {
      this.chunks = null;
      return;
    }
    this.chunks.push(chunk);
  }
}
