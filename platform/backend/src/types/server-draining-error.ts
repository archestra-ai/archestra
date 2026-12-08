import { ApiError } from "@archestra/shared/types";

/**
 * An intentional refusal of new requests during graceful shutdown. The
 * internal code lets a client tell it from an outage: the next request reaches
 * another replica, so the frontend does not report it as a failure.
 */
export class ServerDrainingError extends ApiError {
  constructor() {
    super(503, "Server is shutting down", "server_draining");
    this.name = "ServerDrainingError";
  }
}
