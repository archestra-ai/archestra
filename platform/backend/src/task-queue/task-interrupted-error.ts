/**
 * Thrown by a handler whose work was cut short by this process shutting down.
 * The queue hands the task back without spending an attempt, so another
 * replica (or this one after it restarts) runs it again from the start.
 */
export class TaskInterruptedByShutdownError extends Error {
  constructor() {
    super("Task interrupted by server shutdown");
    this.name = "TaskInterruptedByShutdownError";
  }
}
