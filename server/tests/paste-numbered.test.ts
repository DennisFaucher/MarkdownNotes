import { describe, expect, it } from "vitest";
import { parsePastedMarkdown } from "../../web/src/editor/pasteMarkdown.js";

const out = (text: string) => parsePastedMarkdown(text, 0).map((l) => `${l.depth}|${l.content}`);

describe("a list number alone on its line (Copilot summaries)", () => {
  it("joins the number to the text on the next line and keeps it", () => {
    expect(out("## Takeaways\n1.\n**Start now:** begin.\n2.\n**Own it:** assign.")).toEqual([
      "0|## Takeaways",
      "1|1. **Start now:** begin.",
      "1|2. **Own it:** assign.",
    ]);
  });

  it("is not thrown off by blank lines after a number, or by the number lines being indented differently", () => {
    expect(out("## T\n1.\n\nfirst\n   2.\n\nsecond")).toEqual(["0|## T", "1|1. first", "1|2. second"]);
  });

  it("uses the text line's indent, so numbered items stay siblings", () => {
    const lines = out("## T\n1.\nalpha\n      2.\nbeta\n    3)\ngamma");
    expect(lines.slice(1).map((l) => l.split("|")[0])).toEqual(["1", "1", "1"]);
  });

  it("leaves ordinary numbered lines exactly as before", () => {
    expect(out("1. one\n2. two")).toEqual(["0|one", "0|two"]);
  });

  it("emits a number that never finds its text rather than losing it", () => {
    expect(out("alpha\n1.")).toEqual(["0|alpha", "0|1."]);
    expect(out("1.\n## Heading")).toEqual(["0|1.", "0|## Heading"]);
    expect(out("1.\n2.\ntext")).toEqual(["0|1.", "0|2. text"]);
  });

  it("does not touch a lone number inside a code fence", () => {
    expect(out("```\n1.\ncode\n```")).toEqual(["0|```", "0|1.", "0|code", "0|```"]);
  });
});
