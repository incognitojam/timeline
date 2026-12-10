/**
 * A timeline card, described as plain data: no functions and no components,
 * so a platform can write one as a short mapping from its event.
 */
export interface CardSpec {
  /** What kind of thing this is, after the source's name: "Episode", "Movie". */
  eyebrow?: string;
  /** Artwork for the thing the card is about. A card without it takes the compact layout. */
  media?: { src: string; thumbhash: string | null };
  title: string;
  subtitle?: string;
  /** Short facts, shown on one line where they fit. */
  facts?: string[];
  /** Prose, cut to two lines until "Show more". */
  body?: string;
}
