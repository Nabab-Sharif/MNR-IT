export function getCCTVChecklistCloudCutoff(now = new Date()) {
  let year = now.getFullYear();
  let month = now.getMonth() - 2;
  while (month < 0) {
    month += 12;
    year -= 1;
  }
  const lastDayOfMonth = new Date(year, month + 1, 0).getDate();
  const day = Math.min(now.getDate(), lastDayOfMonth);
  return `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function isCCTVChecklistOlderThanCutoff(row, cutoff) {
  const date = String(row?.date ?? "");
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && date < cutoff;
}

export function splitCCTVChecklistRows(rows, cutoff) {
  const archive = [];
  const cloud = [];
  for (const row of rows || []) {
    if (isCCTVChecklistOlderThanCutoff(row, cutoff)) archive.push(row);
    else cloud.push(row);
  }
  return { archive, cloud };
}

export function mergeCCTVChecklistRows(archiveRows, cloudRows) {
  const byId = new Map();
  for (const row of archiveRows || []) {
    if (row?.id !== undefined && row?.id !== null) byId.set(String(row.id), row);
  }
  for (const row of cloudRows || []) {
    if (row?.id === undefined || row?.id === null) continue;
    const key = String(row.id);
    const archived = byId.get(key);
    const cloudUpdated = Date.parse(row.updated_at || row.created_at || "") || 0;
    const archiveUpdated = Date.parse(archived?.updated_at || archived?.created_at || "") || 0;
    if (!archived || cloudUpdated >= archiveUpdated) byId.set(key, row);
  }
  return Array.from(byId.values());
}