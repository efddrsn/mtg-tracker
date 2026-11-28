import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openSessions(path, { now = Date.now, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('Expiração inválida.');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS shopping_sessions (
      conversation TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      state TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS shopping_deliveries (
      conversation TEXT NOT NULL REFERENCES shopping_sessions(conversation) ON DELETE CASCADE,
      delivery_key TEXT NOT NULL,
      receipt TEXT NOT NULL,
      PRIMARY KEY (conversation, delivery_key)
    );
    CREATE TABLE IF NOT EXISTS shopping_turns (
      conversation TEXT NOT NULL REFERENCES shopping_sessions(conversation) ON DELETE CASCADE,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      state TEXT NOT NULL,
      PRIMARY KEY (conversation, message_id)
    );
  `);
  const read = db.prepare('SELECT state, expires_at FROM shopping_sessions WHERE conversation = ?');
  const removeExpired = db.prepare('DELETE FROM shopping_sessions WHERE expires_at <= ?');
  const write = db.prepare(`
    INSERT INTO shopping_sessions VALUES (?, ?, ?)
    ON CONFLICT(conversation) DO UPDATE SET expires_at = excluded.expires_at, state = excluded.state
  `);
  const readTurn = db.prepare('SELECT state, session_id FROM shopping_turns WHERE conversation = ? AND message_id = ?');
  const writeTurn = db.prepare(`
    INSERT INTO shopping_turns VALUES (?, ?, ?, ?)
    ON CONFLICT(conversation, message_id) DO UPDATE SET session_id = excluded.session_id, state = excluded.state
  `);
  const readDelivery = db.prepare('SELECT receipt FROM shopping_deliveries WHERE conversation = ? AND delivery_key = ?');
  const writeDelivery = db.prepare(`
    INSERT INTO shopping_deliveries VALUES (?, ?, ?)
    ON CONFLICT(conversation, delivery_key) DO UPDATE SET receipt=excluded.receipt
  `);
  const deleteDeliveries = db.prepare('DELETE FROM shopping_deliveries WHERE conversation = ?');
  const redactTurns = db.prepare('UPDATE shopping_turns SET state = ? WHERE conversation = ? AND message_id != ?');
  function atomic(callback) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function save(conversation, state) {
    write.run(conversation, now() + ttlMs, JSON.stringify(state));
  }
  function empty() {
    return { sessionId: randomUUID(), listId: randomUUID(), revision: 0,
      updatedAt: new Date(now()).toISOString(), items: [], history: [], preferences: { preferredStores: 5 }, plan: null };
  }
  function get(conversation) {
    const row = read.get(conversation);
    if (!row || row.expires_at <= now()) throw new Error('Sessão expirada.');
    return JSON.parse(row.state);
  }

  return {
    close: () => db.close(),
    begin(conversation, messageId, messages) {
      return atomic(() => {
        removeExpired.run(now());
        const row = read.get(conversation);
        const state = row ? JSON.parse(row.state) : empty();
        const recorded = readTurn.get(conversation, messageId);
        if (recorded) return JSON.parse(recorded.state);
        save(conversation, state);
        const turn = { messages: [...(state.history ?? []), ...messages], steps: 0, finished: false };
        writeTurn.run(conversation, messageId, state.sessionId, JSON.stringify(turn));
        return turn;
      });
    },
    get,
    checkpoint(conversation, messageId, turn) {
      atomic(() => {
        const state = get(conversation);
        const { sessionId } = state;
        const recorded = readTurn.get(conversation, messageId);
        if (!recorded || recorded.session_id !== sessionId) throw new Error('Sessão alterada.');
        if (turn.finished) {
          state.history = turn.reset ? [] : turn.messages
            .filter(({ role, content, tool_calls }) => ['user', 'assistant'].includes(role) && content && !tool_calls)
            .slice(-8).map(({ role, content }) => ({ role, content: content.slice(0, 800) }));
          save(conversation, state);
        }
        writeTurn.run(conversation, messageId, sessionId, JSON.stringify(turn));
      });
    },
    claimDelivery(conversation, key) {
      return atomic(() => {
        get(conversation);
        const row = readDelivery.get(conversation, key);
        if (row) return JSON.parse(row.receipt);
        writeDelivery.run(conversation, key, JSON.stringify({ status: 'unknown' }));
        return null;
      });
    },
    finishDelivery(conversation, key, receipt) {
      writeDelivery.run(conversation, key, JSON.stringify(receipt));
    },
    tool(conversation, messageId, callId, apply) {
      return atomic(() => {
        const state = get(conversation);
        const recorded = readTurn.get(conversation, messageId);
        if (!recorded || recorded.session_id !== state.sessionId) throw new Error('Sessão alterada.');
        const turn = JSON.parse(recorded.state);
        const existing = turn.messages.find((message) => message.role === 'tool' && message.tool_call_id === callId);
        if (existing) return turn;
        let result = apply(state);
        if (result?.reset) {
          Object.assign(state, empty());
          redactTurns.run(JSON.stringify({ finished: true, result: { duplicate: true } }), conversation, messageId);
          deleteDeliveries.run(conversation);
          result = { sessionId: state.sessionId, listId: state.listId, revision: state.revision };
          // Keep the delivery receipt across reset, with only the current tool exchange.
          const assistant = turn.messages.findLast((message) => message.role === 'assistant');
          turn.messages = [turn.messages.findLast(({ role }) => role === 'user'), { ...assistant, tool_calls: assistant.tool_calls.filter(({ id }) => id === callId) }];
          turn.reset = true;
        }
        turn.messages.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify(result) });
        save(conversation, state);
        writeTurn.run(conversation, messageId, state.sessionId, JSON.stringify(turn));
        return turn;
      });
    },
  };
}
