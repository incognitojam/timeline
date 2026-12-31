import { createResource, Show } from "solid-js";
import { useNavigate, useParams, useSearchParams, A } from "@solidjs/router";
import { fetchEvent } from "../lib/api";
import { buildConversationUrl, buildTimelineUrl } from "../lib/routes";
import LoadError from "../ui/LoadError";

/**
 * Stable deep-link target for individual events. Agents (and humans) can hand
 * out `<base>/event/<id>` and land on the timeline view scrolled to that
 * event, with the conversation pane auto-opened for message events.
 *
 * Behaviour:
 *   1. Fetch the event by id.
 *   2. Replace this URL with the timeline at that event, or the conversation
 *      Info panel for a T3 delivery link.
 *   3. On 404, render a friendly "not found" with a link back to the timeline.
 *   4. On any other failure, say so and offer to try again.
 */
export default function EventRedirect() {
  const params = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [search] = useSearchParams();

  const id = () => parseInt(params.id, 10);

  const [event, { refetch }] = createResource(id, async (eventId) => {
    if (!Number.isFinite(eventId) || eventId <= 0) return null;
    const ev = await fetchEvent(eventId);
    if (ev) {
      if (search.panel === "t3" && ev.conversation_id && (ev.source === "discord" || ev.source === "google-messages" || ev.source === "whatsapp")) {
        navigate(buildConversationUrl(ev.source, ev.conversation_id) + "?panel=t3" +
          (typeof search.follow === "string" ? "&follow=" + encodeURIComponent(search.follow) : ""), { replace: true });
        return ev;
      }
      const ts = ev.timestamp;
      const iso = ts instanceof Date ? ts.toISOString() : ts;
      const date = iso ? iso.slice(0, 10) : undefined;
      navigate(buildTimelineUrl({ date, eventId }), { replace: true });
    }
    return ev;
  });

  return (
    <div class="flex h-full items-center justify-center text-sm text-muted-foreground">
      <Show
        when={!event.loading}
        fallback={<span>Loading event #{params.id}…</span>}
      >
        <Show
          when={event.error === undefined}
          fallback={<LoadError what={`event #${params.id}`} onRetry={refetch} />}
        >
          <Show
            when={event() === null}
            fallback={<span>Redirecting…</span>}
          >
            <div class="text-center">
              <p class="mb-2">Event #{params.id} not found.</p>
              <A href={buildTimelineUrl()} class="text-primary underline">Back to timeline</A>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  );
}
