import { describe, expect, it } from "vitest";
import { COLORS, colorCss, colorProps, toHex } from "../src/core/colors";

describe("ゾーンの色", () => {
  it("名前はテーマの変数、#rrggbb はそのまま、ほかは既定", () => {
    for (const [name, css] of Object.entries(COLORS)) expect(colorCss(name)).toBe(css);
    expect(colorCss("#12abEF")).toBe("#12abEF");
    for (const v of ["", undefined, null, 3, "#fff", "toString", "red; background: url(x)"]) expect(colorCss(v)).toBe("");
  });
  it("選んでいないゾーンは空にして、前の上書きを取り消す", () => {
    expect(colorProps({ projects: "pink", archives: "#102030" })).toEqual({
      "--folder-zones-color-projects": "var(--color-pink)", "--folder-zones-color-areas": "", "--folder-zones-color-resources": "",
      "--folder-zones-color-archives": "#102030", "--folder-zones-color-unsorted": "",
    });
  });
  it("計算済みの色を #rrggbb にする", () => {
    expect(toHex("rgb(233, 115, 25)")).toBe("#e97319");
    expect(toHex("rgba(0, 10, 255, 0.5)")).toBe("#000aff");
    expect(toHex("color(srgb 1 0.5 0)")).toBe("#ff8000");
    expect(toHex("color(srgb 1e-7 0 1)")).toBe("#0000ff");
    expect(toHex("oklch(0.5 0.1 20)")).toBe("#808080");
  });
});
