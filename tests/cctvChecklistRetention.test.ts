import { describe, expect, it } from "bun:test";
import {
  getCCTVChecklistCloudCutoff,
  splitCCTVChecklistRows,
} from "../src/lib/cctvChecklistRetention";

describe("CCTV checklist retention", () => {
  it("keeps the latest two calendar months in Cloud from the current date", () => {
    expect(getCCTVChecklistCloudCutoff(new Date(2026, 11, 6))).toBe("2026-10-06");
  });

  it("archives dates before the cutoff and keeps the cutoff date in Cloud", () => {
    const { archive, cloud } = splitCCTVChecklistRows([
      { id: "older", date: "2026-10-05" },
      { id: "cutoff", date: "2026-10-06" },
      { id: "newer", date: "2026-12-06" },
      { id: "unknown", date: "" },
    ], "2026-10-06");

    expect(archive.map((row) => row.id)).toEqual(["older"]);
    expect(cloud.map((row) => row.id)).toEqual(["cutoff", "newer", "unknown"]);
  });

  it("clamps the cutoff to the last valid day in a shorter target month", () => {
    expect(getCCTVChecklistCloudCutoff(new Date(2026, 0, 31))).toBe("2025-11-30");
  });
});