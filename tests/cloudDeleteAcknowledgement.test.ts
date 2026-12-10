import { describe, expect, it } from "bun:test";
import { allRequestedRowsDeleted } from "../src/lib/cloudDeleteAcknowledgement";

describe("allRequestedRowsDeleted", () => {
  it("does not report success when Cloud returns no deleted row ids", () => {
    expect(allRequestedRowsDeleted(["checklist-1"], [])).toBe(false);
  });

  it("reports success only when every existing checklist id was deleted", () => {
    expect(allRequestedRowsDeleted(["checklist-1", "checklist-2"], ["checklist-1", "checklist-2"])).toBe(true);
    expect(allRequestedRowsDeleted(["checklist-1", "checklist-2"], ["checklist-1"])).toBe(false);
  });
});