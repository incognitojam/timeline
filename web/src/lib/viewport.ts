import { type Accessor, createSignal, onCleanup } from "solid-js";

/** Whether the viewport is below Tailwind's `md` breakpoint, where side panels give way to full-width screens. */
export function createPhoneWidth(): Accessor<boolean> {
  const query = window.matchMedia("(width < 48rem)");
  const [matches, setMatches] = createSignal(query.matches);
  const update = () => setMatches(query.matches);
  query.addEventListener("change", update);
  onCleanup(() => query.removeEventListener("change", update));
  return matches;
}
