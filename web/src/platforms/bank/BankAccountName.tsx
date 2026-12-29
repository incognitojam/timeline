import { Show } from "solid-js";
import { useInboxSources } from "../../lib/queries";

/** What the owner calls the account an event is stored under. */
export default function BankAccountName(props: { account: string }) {
  const query = useInboxSources();
  // Reading data still loading would hold back the whole day.
  const name = () => query.isPending ? undefined : query.data?.sources.find(source => source.parser === "bank" && source.sourceAccount === props.account)?.account;
  return <Show when={name()}>{label => <>{" "}&bull; {label()}</>}</Show>;
}
