/** Says that something could not be loaded, with a button to try again. */
export default function LoadError(props: { what: string; onRetry: () => unknown; class?: string }) {
  return (
    <p role="alert" class={`text-destructive ${props.class ?? ""}`}>
      Couldn’t load {props.what}.{" "}
      <button type="button" class="text-primary underline" onClick={() => void props.onRetry()}>Try again</button>
    </p>
  );
}
