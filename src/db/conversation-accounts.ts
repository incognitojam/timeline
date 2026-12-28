import { conversationTypeClause } from "./conversation-types";
import type { QueryExecutor } from "./pool";

export interface ConversationAccount {
  source: string;
  sourceAccount: string | null;
}

/**
 * Every source and account holding messages with this conversation id: sources
 * can share one (phone and google-messages do), and two accounts can each hold
 * a copy of one chat. `source` keeps to that source.
 *
 * No index leads with conversation_id, so this skip-scans
 * idx_events_conversation_id: one seek per source and account, then one probe
 * each. conversation_summaries would be simpler, but it leaves out messages
 * without a title.
 */
export async function conversationAccounts(
  db: QueryExecutor,
  conversationId: string,
  source?: string,
): Promise<ConversationAccount[]> {
  const messages = `events INDEXED BY idx_events_conversation_id WHERE conversation_id IS NOT NULL AND ${conversationTypeClause()}`;
  const sources = source === undefined
    ? `SELECT MIN(source) FROM ${messages}
       UNION ALL
       SELECT (SELECT MIN(source) FROM ${messages} AND source > sources.source) FROM sources WHERE source IS NOT NULL`
    : "SELECT ?";
  return db.query<ConversationAccount>(
    `WITH RECURSIVE
       sources(source) AS (${sources}),
       accounts(source, account) AS (
         SELECT source, (SELECT MIN(source_account) FROM ${messages} AND source = sources.source AND source_account IS NOT NULL)
         FROM sources WHERE source IS NOT NULL
         UNION ALL
         SELECT source, (SELECT MIN(source_account) FROM ${messages} AND source = accounts.source AND source_account > accounts.account)
         FROM accounts WHERE account IS NOT NULL
       ),
       pairs(source, account) AS (
         SELECT source, account FROM accounts WHERE account IS NOT NULL
         UNION ALL
         SELECT source, NULL FROM sources WHERE source IS NOT NULL
       )
     SELECT source, account AS sourceAccount FROM pairs
     WHERE EXISTS (SELECT 1 FROM ${messages} AND source = pairs.source AND source_account IS pairs.account AND conversation_id = ?)`,
    ...(source === undefined ? [] : [source]),
    conversationId,
  );
}
