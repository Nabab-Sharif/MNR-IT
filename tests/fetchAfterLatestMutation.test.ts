import { describe, expect, it } from "bun:test";
import { fetchAfterLatestMutation } from "../src/lib/fetchAfterLatestMutation";

describe("fetchAfterLatestMutation", () => {
  it("retries a cloud read if a local write completes while it is in flight", async () => {
    let version = 0;
    let calls = 0;
    const accepted: string[][] = [];

    const rows = await fetchAfterLatestMutation(
      async () => {
        calls += 1;
        if (calls === 1) {
          version += 1;
          return ["deleted row returned by stale read"];
        }
        return ["current cloud rows"];
      },
      () => version,
      (fresh) => accepted.push(fresh),
    );

    expect(calls).toBe(2);
    expect(rows).toEqual(["current cloud rows"]);
    expect(accepted).toEqual([["current cloud rows"]]);
  });
});