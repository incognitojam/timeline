import githubDark from "@pierre/highlights/themes/github-dark";
import githubLight from "@pierre/highlights/themes/github-light";
import { createHighlightsPlugin } from "@pierre/words/highlights";

export const themes = { light: githubLight, dark: githubDark };

// Loaded on demand by Markdown. With `defaultColor: false`, tokens carry each
// theme's colour and font styles as --hls-* custom properties, which app.css
// applies for the current colour scheme.
export const highlighter = createHighlightsPlugin({ themes, defaultColor: false });
