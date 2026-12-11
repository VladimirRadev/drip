import { describe, expect, it } from "vitest";
import { formatAda, formatBps, formatDateTime, formatDuration, formatRate, parseAda, shortAddress, txUrl } from "./format";

describe("format", () => {
  it("formatAda groups thousands and keeps 6 decimals", () => {
    expect(formatAda(0n)).toBe("0.000000");
    expect(formatAda(12_345_678n)).toBe("12.345678");
    expect(formatAda(1_234_567_000_001n)).toBe("1,234,567.000001");
    expect(formatAda(1_999_999n, 2)).toBe("1.99");
    expect(formatAda(5_000_000n, 0)).toBe("5");
    expect(formatAda(-1_500_000n)).toBe("-1.500000");
  });

  it("parseAda accepts plain decimals and rejects the rest", () => {
    expect(parseAda("12.5")).toBe(12_500_000n);
    expect(parseAda(" 1,000 ")).toBe(1_000_000_000n);
    expect(parseAda("0.000001")).toBe(1n);
    expect(parseAda("3.")).toBe(3_000_000n);
    for (const bad of ["", "-1", "1e3", "0.0000001", "abc", "1.2.3"]) expect(parseAda(bad)).toBeNull();
  });

  it("formatDuration shows the two largest units", () => {
    expect(formatDuration(93_784_000)).toBe("1d 2h");
    expect(formatDuration(3_600_000)).toBe("1h");
    expect(formatDuration(61_000)).toBe("1m 1s");
    expect(formatDuration(500)).toBe("<1s");
    expect(formatDuration(-5)).toBe("0s");
  });

  it("formatRate picks the smallest unit that streams at least 1 ADA", () => {
    expect(formatRate(86_400_000_000n, 0, 86_400_000)).toBe("1.000000 ADA/second");
    expect(formatRate(100_000_000n, 0, 86_400_000)).toBe("4.166666 ADA/hour");
    expect(formatRate(10_000_000n, 0, 30 * 86_400_000)).toBe("0.333333 ADA/day");
    expect(formatRate(1n, 5, 5)).toBe("—");
  });

  it("formats addresses, links, dates and fees", () => {
    expect(shortAddress("addr_test1qrh7whepuquq70ple58nt76ags7gceeww8azud63wglhxcdm")).toBe("addr_test1qr…lhxcdm");
    expect(shortAddress("addr_test1short")).toBe("addr_test1short");
    expect(txUrl("ab")).toBe("https://preprod.cardanoscan.io/transaction/ab");
    expect(formatDateTime(Date.UTC(2026, 11, 13, 18, 0), "UTC")).toBe("13 Dec 2026, 18:00");
    expect(formatBps(25)).toBe("0.25%");
  });
});
