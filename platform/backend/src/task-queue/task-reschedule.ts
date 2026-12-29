/**
 * Thrown by a handler that is not done yet and wants to run again at `at`
 * (e.g. polling an external job). The queue re-arms the same row as pending
 * without spending an attempt, so a handler may re-arm any number of times.
 */
export class TaskReschedule extends Error {
  constructor(readonly at: Date) {
    super(`Task rescheduled for ${at.toISOString()}`);
    this.name = "TaskReschedule";
  }
}
