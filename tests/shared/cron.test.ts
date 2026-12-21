import { describe, expect, it } from "vitest";
import {
  cronError,
  cronMatches,
  cronToPreset,
  nextCronRun,
  parseCron,
  presetCron,
} from "../../src/shared/cron.js";
import { jobNextRun } from "../../src/shared/validate.js";

describe("parseCron", () => {
  it("expands lists, ranges and steps", () => {
    const spec = parseCron("*/15 1-3 1,15 * mon-fri");
    expect([...spec.minutes]).toEqual([0, 15, 30, 45]);
    expect([...spec.hours]).toEqual([1, 2, 3]);
    expect([...spec.days]).toEqual([1, 15]);
    expect([...spec.weekdays]).toEqual([1, 2, 3, 4, 5]);
  });

  it("treats 7 as Sunday", () => {
    expect([...parseCron("0 0 * * 7").weekdays]).toEqual([0]);
  });

  it("reports what is wrong", () => {
    expect(cronError("0 2 * *")).toMatch(/five fields/);
    expect(cronError("60 2 * * *")).toMatch(/minute must be 0 to 59/);
    expect(cronError("0 25 * * *")).toMatch(/hour/);
    expect(cronError("0 2 * * 8")).toMatch(/day of week/);
    expect(cronError("5-1 * * * *")).toMatch(/backwards/);
    expect(cronError("*/0 * * * *")).toMatch(/step/);
    expect(cronError("0 2 * * *")).toBeNull();
  });
});

describe("cronMatches", () => {
  it("reads the schedule in the job's time zone", () => {
    const spec = parseCron("0 2 * * *");
    // 02:00 in Denver (MST, UTC-7) is 09:00 UTC in January.
    expect(
      cronMatches(spec, new Date("2026-01-15T09:00:00Z"), "America/Denver"),
    ).toBe(true);
    expect(
      cronMatches(spec, new Date("2026-01-15T02:00:00Z"), "America/Denver"),
    ).toBe(false);
    expect(cronMatches(spec, new Date("2026-01-15T02:00:00Z"), "UTC")).toBe(
      true,
    );
  });

  it("matches either day field when both are restricted", () => {
    const spec = parseCron("0 0 1 * 1");
    expect(cronMatches(spec, new Date("2026-06-01T00:00:00Z"), "UTC")).toBe(
      true,
    ); // the 1st (a Monday)
    expect(cronMatches(spec, new Date("2026-06-08T00:00:00Z"), "UTC")).toBe(
      true,
    ); // a Monday
    expect(cronMatches(spec, new Date("2026-06-09T00:00:00Z"), "UTC")).toBe(
      false,
    );
  });
});

describe("nextCronRun", () => {
  it("finds the next daily run", () => {
    expect(
      nextCronRun(
        "30 2 * * *",
        new Date("2026-03-10T10:00:00Z"),
        "UTC",
      )?.toISOString(),
    ).toBe("2026-03-11T02:30:00.000Z");
  });

  it("is strictly after the start time", () => {
    expect(
      nextCronRun(
        "30 2 * * *",
        new Date("2026-03-10T02:30:00Z"),
        "UTC",
      )?.toISOString(),
    ).toBe("2026-03-11T02:30:00.000Z");
  });

  it("finds the next weekly run", () => {
    // 2026-03-10 is a Tuesday; next Sunday is the 15th.
    expect(
      nextCronRun(
        "0 3 * * 0",
        new Date("2026-03-10T00:00:00Z"),
        "UTC",
      )?.toISOString(),
    ).toBe("2026-03-15T03:00:00.000Z");
  });

  it("follows the time zone, including half hour offsets", () => {
    expect(
      nextCronRun(
        "0 2 * * *",
        new Date("2026-01-15T00:00:00Z"),
        "Asia/Kolkata",
      )?.toISOString(),
    ).toBe("2026-01-15T20:30:00.000Z");
    expect(
      nextCronRun(
        "0 2 * * *",
        new Date("2026-07-15T00:00:00Z"),
        "America/Denver",
      )?.toISOString(),
    ).toBe("2026-07-15T08:00:00.000Z");
  });

  it("answers null for a date that never comes", () => {
    expect(
      nextCronRun("0 0 31 2 *", new Date("2026-01-01T00:00:00Z"), "UTC"),
    ).toBeNull();
  });

  it("is null for manual and disabled jobs", () => {
    const from = new Date("2026-01-01T00:00:00Z");
    expect(
      jobNextRun({ cron: "", timezone: "UTC", enabled: true }, from),
    ).toBeNull();
    expect(
      jobNextRun({ cron: "0 2 * * *", timezone: "UTC", enabled: false }, from),
    ).toBeNull();
    expect(
      jobNextRun({ cron: "0 2 * * *", timezone: "UTC", enabled: true }, from),
    ).toBe("2026-01-01T02:00:00.000Z");
  });
});

describe("presets", () => {
  it("builds daily and weekly crons", () => {
    expect(presetCron("daily", "02:30")).toBe("30 2 * * *");
    expect(presetCron("weekly", "23:05", 6)).toBe("5 23 * * 6");
    expect(() => presetCron("daily", "24:00")).toThrow();
    expect(() => presetCron("daily", "2pm")).toThrow();
    expect(() => presetCron("weekly", "01:00", 7)).toThrow();
  });

  it("reads them back for the editor", () => {
    expect(cronToPreset("30 2 * * *")).toEqual({
      preset: "daily",
      time: "02:30",
      weekday: 0,
    });
    expect(cronToPreset("5 23 * * 6")).toEqual({
      preset: "weekly",
      time: "23:05",
      weekday: 6,
    });
    expect(cronToPreset("*/5 * * * *").preset).toBe("custom");
    expect(cronToPreset("").preset).toBe("none");
  });
});
