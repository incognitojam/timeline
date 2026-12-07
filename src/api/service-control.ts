type SyncConfigChangedNotifier = () => void;

let notifySyncConfigChangedCallback: SyncConfigChangedNotifier = () => {};

export function setSyncConfigChangedNotifier(callback: SyncConfigChangedNotifier): void {
  notifySyncConfigChangedCallback = callback;
}

export function notifySyncConfigChanged(): void {
  notifySyncConfigChangedCallback();
}

let notifyInboxConfigChangedCallback: () => void = () => {};
let inboxReloadError: string | null = null;

export function setInboxConfigChangedNotifier(callback: () => void): void {
  notifyInboxConfigChangedCallback = callback;
}

/** Asks the worker to restart its inbox watcher with the stored sources. */
export function notifyInboxConfigChanged(): void {
  notifyInboxConfigChangedCallback();
}

/** The worker's last inbox reload failure, or null once a reload succeeds. */
export function setInboxReloadError(error: string | null): void {
  inboxReloadError = error;
}

export function getInboxReloadError(): string | null {
  return inboxReloadError;
}

let databaseInitializedByService = false;

/**
 * Called by the service once it has run initDb() itself, before starting the
 * scheduler worker. The API then skips its own initDb(), which would otherwise
 * run schema work while syncs are already writing.
 */
export function markDatabaseInitializedByService(): void {
  databaseInitializedByService = true;
}

export function isDatabaseInitializedByService(): boolean {
  return databaseInitializedByService;
}
