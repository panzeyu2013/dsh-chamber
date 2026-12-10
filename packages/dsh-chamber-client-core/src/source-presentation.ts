/** Whether to mount the official Chat body in this source's ordinary main view. */
export interface SourcePresentation {
  getSnapshot(): boolean
  subscribe(listener: () => void): () => void
}
