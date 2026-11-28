export function createShoppingModel({ apiKey, model, endpoint = 'https://api.openai.com/v1/chat/completions' }) {
  if (!apiKey || !model) throw new Error('Configure SHOPPING_MODEL e SHOPPING_MODEL_API_KEY.');
  return async ({ messages, tools }) => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, tools, parallel_tool_calls: false }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!response.ok) throw new Error(`Modelo indisponível (HTTP ${response.status}).`);
    const choice = (await response.json()).choices?.[0];
    if (!choice?.message || choice.finish_reason === 'length') throw new Error('Resposta incompleta do modelo.');
    return { role: 'assistant', content: choice.message.content ?? null,
      ...(choice.message.tool_calls?.length ? { tool_calls: choice.message.tool_calls } : {}) };
  };
}
