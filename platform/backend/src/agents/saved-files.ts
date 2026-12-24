/** A file a run's tool saved, and whose files it is. */
export type SavedFileRef = {
  fileId: string;
  organizationId: string;
  userId: string;
};

/**
 * Collects the files one run's tools saved for the person (`save_file`,
 * `download_file`, …), the root agent's and every delegated subagent's, since
 * one sink is shared down the delegation chain. A ChatOps run reads it at the
 * end to post them into the thread.
 */
export class SavedFileSink {
  private readonly files = new Map<string, SavedFileRef>();

  add(file: SavedFileRef): void {
    if (!this.files.has(file.fileId)) this.files.set(file.fileId, file);
  }

  /** The saved files, each once, in the order they were first saved. */
  list(): SavedFileRef[] {
    return [...this.files.values()];
  }
}
