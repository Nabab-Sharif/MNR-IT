type ChecklistIdentity = {
  id: string | number;
  nvr_id?: string | number | null;
  date?: string | null;
};

const checklistDayKey = (row: ChecklistIdentity) => {
  const nvrId = String(row.nvr_id ?? "").trim();
  const date = String(row.date ?? "").trim();
  return nvrId && date ? `${nvrId}\u0000${date}` : null;
};

export function getCCTVChecklistDeleteIds(
  rows: ChecklistIdentity[],
  requestedIds: Array<string | number>,
) {
  const requested = new Set(requestedIds.filter((id) => id !== null && id !== undefined).map(String));
  const dayKeys = new Set<string>();

  for (const row of rows) {
    if (requested.has(String(row.id))) {
      const key = checklistDayKey(row);
      if (key) dayKeys.add(key);
    }
  }

  const idsToDelete = new Map<string, string | number>();
  for (const id of requestedIds) {
    if (id !== null && id !== undefined) idsToDelete.set(String(id), id);
  }
  for (const row of rows) {
    const key = checklistDayKey(row);
    if (key && dayKeys.has(key)) idsToDelete.set(String(row.id), row.id);
  }

  return Array.from(idsToDelete.values());
}