/** A stored image for the thing an event is about, as the day view receives it. */
export interface EventArtwork {
  /** Relative to the media root; served under /api/media/. */
  path: string;
  thumbhash: string | null;
  width: number;
  height: number;
}
