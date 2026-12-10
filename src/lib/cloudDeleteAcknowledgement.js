export function allRequestedRowsDeleted(expectedIds, deletedIds) {
  const deleted = new Set((deletedIds || []).map(String));
  return (expectedIds || []).every((id) => deleted.has(String(id)));
}