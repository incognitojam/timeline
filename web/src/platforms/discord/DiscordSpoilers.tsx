import { createMemo, createSignal, For, type JSX, Show } from "solid-js";
import { splitDiscordSpoilers } from "./spoilers";

// Hidden and revealed text share this box, so revealing never moves the text around it.
const BOX_CLASS = "rounded-sm px-0.5 box-decoration-clone";
const HIDDEN_CLASS = `${BOX_CLASS} select-none bg-muted-foreground/40 forced-colors:bg-[GrayText]`;
// Keeps the text's space, but takes it out of the accessibility tree, text
// selection, tooltips and in-page find.
const CONCEALED_CLASS = "invisible";

const FOCUS_CLASS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function RevealableSpoiler(props: { children: JSX.Element }): JSX.Element {
  const [revealed, setRevealed] = createSignal(false);
  const reveal = (event: Event) => {
    if (revealed()) return;
    event.preventDefault();
    event.stopPropagation();
    setRevealed(true);
  };
  return (
    // A <button> can't wrap across lines with the text around it.
    <span
      role={revealed() ? undefined : "button"}
      aria-label={revealed() ? undefined : "Reveal spoiler"}
      // Still focusable once revealed, so keyboard users keep their place.
      tabindex={revealed() ? -1 : 0}
      class={`${FOCUS_CLASS} ${revealed()
        ? `${BOX_CLASS} bg-muted-foreground/15`
        : `${HIDDEN_CLASS} cursor-pointer hover:bg-muted-foreground/50`}`}
      onClick={reveal}
      // As on a <button>: Space acts on release, so holding it doesn't scroll the page.
      onKeyDown={(event) => {
        if (event.key === "Enter") reveal(event);
        else if (event.key === " " && !revealed()) event.preventDefault();
      }}
      onKeyUp={(event) => {
        if (event.key === " ") reveal(event);
      }}
    >
      <span class={revealed() ? undefined : CONCEALED_CLASS}>{props.children}</span>
    </span>
  );
}

interface Props {
  content: string;
  /** Let the reader reveal each spoiler. Leave off inside a link, which can't hold a control. */
  revealable?: boolean;
  /** Renders a run of text, inside or outside a spoiler. */
  children: (text: string) => JSX.Element;
}

/** Message text with its `||spoilers||` hidden. */
export function DiscordSpoilers(props: Props): JSX.Element {
  // Compared by value, so an update that leaves the text alone doesn't hide its spoilers again.
  const content = createMemo(() => props.content);
  const parts = createMemo(() => splitDiscordSpoilers(content()));
  return (
    <For each={parts()}>
      {(part) => (
        <Show when={part.spoiler} fallback={props.children(part.text)}>
          <Show
            when={props.revealable}
            fallback={
              <span role="img" aria-label="Hidden spoiler" class={HIDDEN_CLASS}>
                <span class={CONCEALED_CLASS}>{props.children(part.text)}</span>
              </span>
            }
          >
            <RevealableSpoiler>{props.children(part.text)}</RevealableSpoiler>
          </Show>
        </Show>
      )}
    </For>
  );
}
