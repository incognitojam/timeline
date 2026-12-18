export class DiscordRequestStoppedError extends Error {}
export class DiscordAuthenticationError extends DiscordRequestStoppedError {}

export const MAX_DISCORD_WAIT_MS = 300_000;

function seconds(value: string | null): number {
  return value && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : NaN;
}

/** One per worker and independently configured Discord integration. */
export class DiscordRequestHold {
  private rejected = false;
  private until = 0;
  private pending = 0;

  constructor(private readonly rejectionMessage: string) {}

  remainingMs(): number {
    return this.pending ? Infinity : Math.max(0, this.until - Date.now());
  }

  get rejection(): DiscordAuthenticationError | null {
    return this.rejected ? new DiscordAuthenticationError(this.rejectionMessage) : null;
  }

  get cooldown(): string | null {
    const ms = this.remainingMs();
    if (!ms) return null;
    if (this.pending) return "Discord rate limited. Waiting for a retry interval.";
    if (!Number.isFinite(ms)) {
      return "Missing Discord retry interval or interval too large. Requests paused until service restart.";
    }
    return `Discord rate limited. Requests paused for ${Math.ceil(ms / 1000)} seconds.`;
  }

  check(): void {
    const rejection = this.rejection;
    if (rejection) throw rejection;
    const cooldown = this.cooldown;
    if (cooldown) throw new DiscordRequestStoppedError(cooldown);
  }

  async observe(response: Response): Promise<void> {
    if (response.status === 401) {
      this.rejected = true;
      void response.body?.cancel().catch(() => {});
      throw new DiscordAuthenticationError(this.rejectionMessage);
    }
    const limited = response.status === 429;
    const exhausted = response.headers.get("X-RateLimit-Remaining") === "0";
    if (!limited && !exhausted && !(response.status === 503 && response.headers.has("Retry-After"))) return;

    const now = Date.now();
    const retry = response.headers.get("Retry-After");
    const reset = seconds(response.headers.get("X-RateLimit-Reset-After"));
    const waits = [
      // Date.parse also accepts malformed numeric strings as dates.
      retry?.endsWith(" GMT") ? Math.max(0, Date.parse(retry) - now) : seconds(retry),
      reset + (exhausted ? 500 : 0),
    ];
    if (limited) {
      // No other job may dispatch while the response body could extend the hold.
      this.pending++;
      try {
        const body: unknown = await response.json().catch(() => null);
        if (body && typeof body === "object" && "retry_after" in body && typeof body.retry_after === "number") {
          waits.push(body.retry_after * 1000);
        }
      } finally {
        this.pending--;
      }
    }
    const valid = waits.filter(ms => ms >= 0);
    const delay = valid.length ? Math.ceil(Math.max(...valid)) : limited ? Infinity : 1000;
    const deadline = now + Math.max(100, delay);
    // Never turn a missing interval or a timer overflow into an immediate retry.
    this.until = Math.max(this.until, Number.isFinite(delay) && delay <= 2_147_483_647 ? deadline : Infinity);
  }
}
