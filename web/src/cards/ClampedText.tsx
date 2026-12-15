import { Show, createSignal, onCleanup, onMount } from "solid-js";

/** Prose cut to two lines, with a "Show more" button only when the cut hides something. */
export default function ClampedText(props: { text: string; class?: string }) {
  const [expanded, setExpanded] = createSignal(false);
  // Truncation depends on the rendered width rather than the character count,
  // so it has to be measured.
  const [clamped, setClamped] = createSignal(false);
  const measureClamp = (el: HTMLElement) => {
    const measure = () => {
      if (!expanded()) setClamped(el.scrollHeight - el.clientHeight > 1);
    };
    // Refs run before the element is in the document, where it has no layout.
    onMount(measure);
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    onCleanup(() => observer.disconnect());
  };

  return (
    <>
      <p ref={measureClamp} class={`text-sm text-muted-foreground mt-1 ${props.class ?? ""} ${expanded() ? "" : "line-clamp-2"}`}>
        {props.text}
      </p>
      <Show when={expanded() || clamped()}>
        <button
          type="button"
          class="text-xs text-primary hover:underline mt-1"
          onClick={(e) => {
            e.stopPropagation();
            setExpanded(!expanded());
          }}
        >
          {expanded() ? "Show less" : "Show more"}
        </button>
      </Show>
    </>
  );
}
