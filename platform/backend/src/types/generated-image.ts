/** An image a model drew during a run, saved as one of the user's files. */
export type GeneratedImage = {
  fileId: string;
  /** The organization and user the file belongs to. */
  organizationId: string;
  userId: string;
  filename: string;
  mimeType: string;
  data: Buffer;
};
