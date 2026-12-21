import { describe, expect, it } from "vitest";
import { formatBytes, formatCount, formatLatency, formatPercent, formatRatio, serverUptimeShortText } from "../../src/client/lib/format";

describe("monitoring number formatting", () => {
  it("never exposes invalid numeric values", () => {
    expect(formatPercent(null)).toBe("--");
    expect(formatRatio(Number.NaN)).toBe("--");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("--");
  });

  it("removes signed zero and formats tiny percentages", () => {
    expect(formatPercent(-0)).toBe("0.0%");
    expect(formatPercent(0.004)).toBe("<0.01%");
  });

  it("formats operational units without scientific notation", () => {
    expect(formatBytes(1_073_741_824)).toBe("1 GB");
    expect(formatLatency(1250)).toBe("1.25 s");
    expect(formatRatio(1.5)).toBe("1.5x");
    expect(formatCount(1250)).toBe("1.3K");
  });

  it("keeps a long uptime short: two units, then days only after a year", () => {
    const uptime = (days: number, hours = 0, minutes = 0) => serverUptimeShortText(((days * 24 + hours) * 60 + minutes) * 60);
    expect([uptime(0, 5, 7), uptime(56, 3, 49), uptime(364, 23, 59), uptime(365), uptime(3650, 23, 59)])
      .toEqual(["5h 7m", "56d 3h", "364d 23h", "365d", "3650d"]);
    expect(serverUptimeShortText(null)).toBe("Not Available");
  });
});

describe("countdown ring clock", () => {
  it("keeps m:ss under an hour and two short units after, so long delays fit the circle", async () => {
    const { clockText } = await import("../../src/client/components/AgentStatusOverview");
    const at = (seconds: number) => clockText(seconds * 1000);
    expect([at(59), at(3599), at(3600), at(3900), at(65 * 3600 + 18 * 60 + 52), at(86400), at(400 * 86400 + 7200)]).toEqual(["0:59", "59:59", "1h", "1h 5m", "2d 17h", "1d", "400d 2h"]);
  });
});
