import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { createShoppingAgent } from './agent.mjs';
import { listView, string } from './list.mjs';

function identifier(value) {
  if (typeof value !== 'string' || !value || value.length > 240 || value !== value.trim())
    throw new Error('Identificador de canal inválido.');
  return value;
}

function conversationKey({ channel, account, recipient }) {
  const identity = JSON.stringify([channel, account, recipient]);
  return `channel:${createHash('sha256').update(identity).digest('hex')}`;
}

/**
 * Adapters verify incoming events and provide canonical recipient and account IDs.
 * The agent handles normalized text or an attachment { name, mimeType, bytes: Uint8Array }.
 * A transport receives the agent message with a route { channel, account, recipient }.
 */
export function createShoppingChannels({ catalog, sessions, model, now, refreshOffers }) {
  const registered = new Set();
  return {
    register({ id, transport }) {
      const channel = identifier(id);
      if (registered.has(channel) || typeof transport?.send !== 'function')
        throw new Error('Canal já registrado ou transporte inválido.');
      const outboundRoute = new AsyncLocalStorage();
      const agent = createShoppingAgent({ catalog, sessions, model, now, refreshOffers, transport: {
        capabilities: transport.capabilities,
        send: (message) => transport.send({ ...message, route: outboundRoute.getStore() }),
      } });
      registered.add(channel);

      const routeFor = ({ recipient, account }) => Object.freeze({
        channel, account: account == null ? null : identifier(account), recipient: identifier(recipient),
      });

      return {
        receive({ recipient, account, messageId, text, attachment }) {
          const route = routeFor({ recipient, account });
          const textIsEmpty = text === undefined || (typeof text === 'string' && !text.trim());
          return outboundRoute.run(route, () => agent.receive({
            conversation: conversationKey(route), messageId: identifier(messageId),
            text: textIsEmpty ? undefined : string(text, 65_536), attachment,
          }));
        },
        getList(identity) {
          const conversation = conversationKey(routeFor(identity));
          try {
            return listView(sessions.get(conversation));
          } catch (error) {
            if (error.message !== 'Sessão expirada.') throw error;
            return null;
          }
        },
      };
    },
  };
}
