import { describe, expect, it } from "bun:test";
import { getCCTVChecklistDeleteIds } from "../src/lib/cctvChecklistDeleteIds";

describe("getCCTVChecklistDeleteIds", () => {
  it("includes hidden duplicates for the selected NVR and date only", () => {
    const rows = [
      { id: "shown", nvr_id: "nvr-1", date: "2026-12-01" },
      { id: "hidden", nvr_id: "nvr-1", date: "2026-12-01" },
      { id: "other-date", nvr_id: "nvr-1", date: "2026-12-02" },
      { id: "other-nvr", nvr_id: "nvr-2", date: "2026-12-01" },
    ];

    expect(getCCTVChecklistDeleteIds(rows, ["shown"])).toEqual(["shown", "hidden"]);
  });

  it("deletes duplicates for every selected day without repeating ids", () => {
    const rows = [
      { id: "a", nvr_id: 1, date: "2026-12-01" },
      { id: "a-copy", nvr_id: "1", date: "2026-12-01" },
      { id: "b", nvr_id: 1, date: "2026-12-02" },
      { id: "b-copy", nvr_id: 1, date: "2026-12-02" },
      { id: "keep", nvr_id: 1, date: "2026-12-03" },
    ];

    expect(getCCTVChecklistDeleteIds(rows, ["a", "b"])).toEqual(["a", "b", "a-copy", "b-copy"]);
  });
});