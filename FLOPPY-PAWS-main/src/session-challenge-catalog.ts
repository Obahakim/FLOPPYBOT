export type CatalogFetcher<T> = (endpoint: string, fetchImpl: typeof fetch) => Promise<T>;

/** Read an unauthenticated catalog, allowing only an advertised session challenge to defer it. */
export async function fetchCatalogOrRequireSession<T>(
  endpoint: string,
  fetchCatalog: CatalogFetcher<T>,
  fetchImpl: typeof fetch,
): Promise<{ catalog: T } | { sessionChallengeRequired: true }> {
  let sessionChallengeRequired = false;
  const observingFetch: typeof fetch = async (input, init) => {
    const response = await fetchImpl(input, init);
    if (response.status === 401 && response.headers.get('x-flop-session-challenge')?.trim()) {
      sessionChallengeRequired = true;
    }
    return response;
  };

  try {
    return { catalog: await fetchCatalog(endpoint, observingFetch) };
  } catch (error) {
    if (sessionChallengeRequired) return { sessionChallengeRequired: true };
    throw error;
  }
}
