export async function fetchAfterLatestMutation(fetchFresh, getVersion, accept) {
  while (true) {
    const version = getVersion();
    const rows = await fetchFresh();
    if (version !== getVersion()) continue;
    if (accept) accept(rows);
    return rows;
  }
}