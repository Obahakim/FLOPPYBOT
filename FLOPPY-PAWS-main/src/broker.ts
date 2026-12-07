const testnetBroker = 'https://broker.testnet.flop.network/v1';

export async function discoverTestnetBrokerModels(apiKey: string): Promise<string[]> {
  const response = await fetch(`${testnetBroker}/models`, {
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error('Could not reach the Testnet broker model catalog. Check the broker key and network connection.');
  });
  if (!response.ok) throw new Error(`Testnet broker model catalog returned HTTP ${response.status}.`);

  let catalog: { data?: unknown };
  try {
    catalog = await response.json() as typeof catalog;
  } catch {
    throw new Error('Testnet broker returned an invalid model catalog.');
  }
  const models = Array.isArray(catalog.data)
    ? [...new Set(catalog.data.flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || !('id' in entry)) return [];
      const id = Reflect.get(entry, 'id');
      return typeof id === 'string' && id.trim() ? [id.trim()] : [];
    }))]
    : [];
  if (models.length === 0) throw new Error('Testnet broker returned no available models.');
  return models;
}

export async function runTestnetBrokerInference(apiKey: string, model: string, prompt: string): Promise<string> {
  const models = await discoverTestnetBrokerModels(apiKey);
  if (!models.includes(model)) {
    throw new Error(`Model "${model}" is not currently available from the Testnet broker. Run /models to discover available models, then rerun setup to select one.`);
  }

  const response = await fetch(`${testnetBroker}/chat/completions`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 256,
      stream: false,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(130_000),
  }).catch(() => {
    throw new Error('Testnet broker request failed or timed out. Check the broker service before retrying.');
  });
  if (!response.ok) throw new Error(`Testnet broker inference returned HTTP ${response.status}.`);

  let result: { choices?: Array<{ message?: { content?: unknown } }> };
  try {
    result = await response.json() as typeof result;
  } catch {
    throw new Error('Testnet broker returned an invalid inference response.');
  }
  const content = result.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('Testnet broker completed the request without text output.');
  }
  return content.trim();
}
