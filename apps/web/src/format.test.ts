import { describe, expect, it } from "vitest";
import { displayValue, fieldLabel } from "./format";

describe("display formatting", () => {
  it("formats canonical values for reviewers", () => {
    expect(displayValue("money", "6126.45 USD")).toBe("$6,126.45");
    expect(displayValue("percent", "4.2")).toBe("4.2%");
    expect(displayValue("date", "2025-11-13")).toBe("Nov 13, 2025");
    expect(displayValue("string", null)).toBe("None");
  });
  it("labels fields", () => {
    expect(fieldLabel("average_rent_1br")).toBe("Average rent 1BR");
  });
});
