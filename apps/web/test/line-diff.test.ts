import { describe, expect, it } from "vitest";
import { hunks, lineDiff } from "@/lib/line-diff";

describe("line diff", () => {
  it("marks removed and added lines with line numbers, removals first", () => {
    const d = lineDiff("a\nb\nc", "a\nB\nc");
    expect(d.map((l) => `${l.kind}:${l.text}:${l.oldNo ?? ""}:${l.newNo ?? ""}`)).toEqual(["same:a:1:1", "del:b:2:", "add:B::2", "same:c:3:3"]);
  });
  it("treats a missing file as all added and keeps context around each change", () => {
    expect(lineDiff(null, "x\ny").every((l) => l.kind === "add")).toBe(true);
    const before = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const after = [...before]; after[2] = "X"; after[25] = "Y";
    const hs = hunks(lineDiff(before.join("\n"), after.join("\n")), 2);
    expect(hs).toHaveLength(2);
    expect(hs[0]!.lines.map((l) => l.text)).toEqual(["l0", "l1", "l2", "X", "l3", "l4"]);
  });
  it("reconstructs both sides exactly", () => {
    const a = "1\n2\n3\n4\n5\n6", b = "0\n2\n3\nx\n5\n6\n7";
    const d = lineDiff(a, b);
    expect(d.filter((l) => l.kind !== "add").map((l) => l.text).join("\n")).toBe(a);
    expect(d.filter((l) => l.kind !== "del").map((l) => l.text).join("\n")).toBe(b);
  });
});
