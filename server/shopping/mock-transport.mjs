export function createMockTransport({ output = () => {}, capabilities = { minCards: 2, maxCards: 10 } } = {}) {
  return {
    capabilities,
    send(message) {
      output(message);
      return { status: 'simulated', id: message.idempotencyKey };
    },
  };
}
