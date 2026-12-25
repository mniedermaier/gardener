import { describe, it, expect } from "vitest";
import * as SunCalc from "suncalc";
import {
  convexHull, gardenDayStart, gardenToday, sunToday, getDaylightInfo, getMonthlyDaylight, getSunDay, getSunPath, shadowOffsetCm, shadowPolygon,
  siteDirection, zoneGapHours, type SunSample,
} from "@/lib/sunlight";

describe("Sunlight calculations", () => {
  // Munich coordinates
  const lat = 48.1351;
  const lon = 11.582;

  it("should calculate daylight info for a date", () => {
    const summer = new Date(2026, 5, 21); // June 21 = summer solstice
    const info = getDaylightInfo(summer, lat, lon);

    expect(info.daylightHours).toBeGreaterThan(15); // Munich gets ~16h daylight in summer
    expect(info.maxAltitudeDeg).toBeGreaterThan(60);
    expect(info.sunrise).toMatch(/^\d{2}:\d{2}$/);
    expect(info.sunset).toMatch(/^\d{2}:\d{2}$/);
  });

  it("should have more daylight in summer than winter", () => {
    const summer = getDaylightInfo(new Date(2026, 5, 21), lat, lon);
    const winter = getDaylightInfo(new Date(2026, 11, 21), lat, lon);

    expect(summer.daylightHours).toBeGreaterThan(winter.daylightHours);
    expect(summer.maxAltitudeDeg).toBeGreaterThan(winter.maxAltitudeDeg);
  });

  it("should calculate 12 months of daylight data", () => {
    const monthly = getMonthlyDaylight(lat, lon, 2026);
    expect(monthly).toHaveLength(12);

    // June should have most daylight
    const june = monthly[5];
    const december = monthly[11];
    expect(june.daylightHours).toBeGreaterThan(december.daylightHours);
  });

  it("should handle polar night where the sun never rises", () => {
    // Svalbard in December: sun stays below the horizon all day
    const info = getDaylightInfo(new Date(2026, 11, 21), 78.2232, 15.6267);

    expect(info.daylightHours).toBe(0);
    expect(info.sunrise).toBe("--:--");
    expect(info.sunset).toBe("--:--");
  });

  it("should handle polar day where the sun never sets", () => {
    // Svalbard in June: sun stays above the horizon all day
    const info = getDaylightInfo(new Date(2026, 5, 21), 78.2232, 15.6267);

    expect(info.daylightHours).toBe(24);
    expect(info.sunrise).toBe("--:--");
    expect(info.sunset).toBe("--:--");
  });
});

describe("getDaylightInfo just after midnight", () => {
  it("returns today's sun, not yesterday's", () => {
    // Munich, 00:05 vs. 12:00 on the same local day: same sunrise and sunset.
    const night = getDaylightInfo(new Date(2026, 9, 10, 0, 5), 48.14, 11.58);
    const noon = getDaylightInfo(new Date(2026, 9, 10, 12, 0), 48.14, 11.58);
    expect(night.sunrise).toBe(noon.sunrise);
    expect(night.sunset).toBe(noon.sunset);
  });
});

// --- the sun on the property map (docs/design/property-map.md §9.1, §18 PR 5) ----------------

const BERLIN = { lat: 52.52, lon: 13.405 };
const SYDNEY = { lat: -33.87, lon: 151.21 };

/** The sun at solar noon of a date (SunCalc's own noon, so the test does not depend on the zone). */
function noonSample(date: Date, lat: number, lon: number): SunSample {
  const noon = SunCalc.getTimes(date, lat, lon).solarNoon;
  const p = SunCalc.getPosition(noon, lat, lon);
  return { time: noon, azimuthDeg: p.azimuth, altitudeDeg: p.altitude };
}

/** Twice the signed area: > 0 counter-clockwise in a y-up frame. */
function isConvex(poly: Array<[number, number]>): boolean {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[(i + 1) % poly.length];
    const [cx, cy] = poly[(i + 2) % poly.length];
    const z = (bx - ax) * (cy - by) - (by - ay) * (cx - bx);
    if (Math.abs(z) < 1e-9) continue;
    if (sign === 0) sign = Math.sign(z);
    else if (Math.sign(z) !== sign) return false;
  }
  return true;
}

/** Point in (or on) a convex polygon. */
function inConvex(poly: Array<[number, number]>, [px, py]: [number, number]): boolean {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[(i + 1) % poly.length];
    const z = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
    if (Math.abs(z) < 1e-6) continue;
    if (sign === 0) sign = Math.sign(z);
    else if (Math.sign(z) !== sign) return false;
  }
  return true;
}

describe("siteDirection", () => {
  it("points up for north on a north-up map and turns with northDeg", () => {
    const up = siteDirection(0, 0);
    expect(up.x).toBeCloseTo(0);
    expect(up.y).toBeCloseTo(-1);
    // North 90° clockwise from map-up: north is to the right, south to the left.
    const north = siteDirection(0, 90);
    expect(north.x).toBeCloseTo(1);
    expect(north.y).toBeCloseTo(0);
    const south = siteDirection(180, 90);
    expect(south.x).toBeCloseTo(-1);
    expect(south.y).toBeCloseTo(0);
    // East on a north-up map: right.
    expect(siteDirection(90, 0).x).toBeCloseTo(1);
  });
});

describe("shadowOffsetCm", () => {
  it("Berlin, 21 June at solar noon: the shadow points north, h / tan(61°) long within 2 %", () => {
    const sun = noonSample(new Date(2026, 5, 21, 12), BERLIN.lat, BERLIN.lon);
    const off = shadowOffsetCm(100, sun, 0)!;
    expect(off.dy).toBeLessThan(0);
    expect(Math.abs(off.dx)).toBeLessThan(Math.abs(off.dy) * 0.05);
    const expected = 100 / Math.tan((61 * Math.PI) / 180);
    expect(Math.hypot(off.dx, off.dy)).toBeGreaterThan(expected * 0.98);
    expect(Math.hypot(off.dx, off.dy)).toBeLessThan(expected * 1.02);
  });

  it("northDeg = 90 turns the direction: the noon shadow then points right (north)", () => {
    const sun = noonSample(new Date(2026, 5, 21, 12), BERLIN.lat, BERLIN.lon);
    const off = shadowOffsetCm(100, sun, 90)!;
    expect(off.dx).toBeGreaterThan(0);
    expect(Math.abs(off.dy)).toBeLessThan(Math.abs(off.dx) * 0.05);
  });

  it("Sydney: the noon shadow points south", () => {
    const sun = noonSample(new Date(2026, 11, 21, 12), SYDNEY.lat, SYDNEY.lon);
    const off = shadowOffsetCm(100, sun, 0)!;
    expect(off.dy).toBeGreaterThan(0);
    expect(Math.abs(off.dx)).toBeLessThan(Math.abs(off.dy) * 0.1);
  });

  it("returns null at an altitude of 2° or less; just above, the shadow is h / tan(altitude), about 28.6 × h (no other cap)", () => {
    expect(shadowOffsetCm(100, { azimuthDeg: 180, altitudeDeg: 2 }, 0)).toBeNull();
    expect(shadowOffsetCm(100, { azimuthDeg: 180, altitudeDeg: -5 }, 0)).toBeNull();
    expect(shadowOffsetCm(0, { azimuthDeg: 180, altitudeDeg: 40 }, 0)).toBeNull();
    const low = shadowOffsetCm(100, { azimuthDeg: 180, altitudeDeg: 2.01 }, 0)!;
    expect(Math.hypot(low.dx, low.dy)).toBeCloseTo(100 / Math.tan((2.01 * Math.PI) / 180), 6);
    expect(Math.hypot(low.dx, low.dy)).toBeLessThan(2900);
  });
});

describe("shadowPolygon", () => {
  it("is convex and contains the footprint and the moved footprint", () => {
    const footprint: Array<[number, number]> = [[0, 0], [300, 0], [300, 200], [0, 200]];
    const offset = { dx: -120, dy: -340 };
    const poly = shadowPolygon(footprint, offset);
    expect(isConvex(poly)).toBe(true);
    for (const p of footprint) {
      expect(inConvex(poly, p)).toBe(true);
      expect(inConvex(poly, [p[0] + offset.dx, p[1] + offset.dy])).toBe(true);
    }
    // A rect moved diagonally: a hexagon.
    expect(poly).toHaveLength(6);
  });

  it("convexHull drops interior and collinear points", () => {
    expect(convexHull([[0, 0], [2, 0], [1, 0], [2, 2], [0, 2], [1, 1]])).toHaveLength(4);
  });
});

describe("getSunPath", () => {
  it("runs from sunrise to sunset in whole quarter hours", () => {
    const date = new Date(2026, 5, 21, 12);
    const path = getSunPath(date, BERLIN.lat, BERLIN.lon);
    const day = getSunDay(date, BERLIN.lat, BERLIN.lon);
    expect(path[0].time.getTime()).toBe(day.sunrise!.getTime());
    expect(path.at(-1)!.time.getTime()).toBe(day.sunset!.getTime());
    for (const s of path.slice(1, -1)) {
      expect(s.time.getMinutes() % 15).toBe(0);
      expect(s.time.getSeconds()).toBe(0);
    }
    for (let i = 1; i < path.length; i++) expect(path[i].time.getTime()).toBeGreaterThan(path[i - 1].time.getTime());
    // About 16.7 h of daylight: ~67 quarter hours.
    expect(path.length).toBeGreaterThan(60);
    expect(path.length).toBeLessThan(72);
    // Azimuths from north, clockwise: up in the north-east, down in the north-west.
    expect(path[0].azimuthDeg).toBeLessThan(90);
    expect(path.at(-1)!.azimuthDeg).toBeGreaterThan(270);
  });

  it("is empty on a polar day and a polar night, which getSunDay names", () => {
    const svalbard = { lat: 78.22, lon: 15.63 };
    expect(getSunPath(new Date(2026, 5, 21), svalbard.lat, svalbard.lon)).toEqual([]);
    expect(getSunDay(new Date(2026, 5, 21), svalbard.lat, svalbard.lon).polar).toBe("day");
    expect(getSunPath(new Date(2026, 11, 21), svalbard.lat, svalbard.lon)).toEqual([]);
    expect(getSunDay(new Date(2026, 11, 21), svalbard.lat, svalbard.lon).polar).toBe("night");
    expect(getSunDay(new Date(2026, 5, 21), BERLIN.lat, BERLIN.lon).polar).toBeNull();
  });
});

/** Runs `fn` with the device in time zone `tz` (Node re-reads TZ on assignment). */
function inZone(tz: string, fn: () => void) {
  const old = process.env.TZ;
  process.env.TZ = tz;
  try {
    fn();
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
}

describe("the garden's day, whatever the device's time zone", () => {
  const ZONES = ["UTC", "Europe/Berlin", "America/Los_Angeles", "Pacific/Auckland", "Asia/Tokyo"];

  it("Berlin, 21 June: sunrise and sunset of that day in Berlin (about 02:43 and 19:33 UTC) on every device", () => {
    for (const tz of ZONES) inZone(tz, () => {
      const date = new Date(2026, 5, 21, 12);
      const day = getSunDay(date, BERLIN.lat, BERLIN.lon);
      expect(day.sunrise!.toISOString(), tz).toMatch(/^2026-06-21T02:4\d/);
      expect(day.sunset!.toISOString(), tz).toMatch(/^2026-06-21T19:3\d/);
      const path = getSunPath(date, BERLIN.lat, BERLIN.lon);
      expect(path[0].time.getTime()).toBe(day.sunrise!.getTime());
      expect(path.at(-1)!.time.getTime()).toBe(day.sunset!.getTime());
      // A garden day starts at its mean midnight: every sample lies within it, in order.
      const start = gardenDayStart(date, BERLIN.lon);
      for (const s of path) {
        expect(s.time.getTime()).toBeGreaterThan(start);
        expect(s.time.getTime()).toBeLessThan(start + 24 * 3_600_000);
      }
    });
  });

  it("Sydney, 21 December seen from Los Angeles: the Sydney day, not the one before", () => {
    inZone("America/Los_Angeles", () => {
      const day = getSunDay(new Date(2026, 11, 21, 12), SYDNEY.lat, SYDNEY.lon);
      // Sydney sunrise ≈ 05:41 AEDT on 21 Dec = 18:41 UTC on 20 Dec.
      expect(day.sunrise!.toISOString()).toMatch(/^2026-12-20T18:/);
      expect(day.sunset!.toISOString()).toMatch(/^2026-12-21T09:/);
    });
  });

  it("gardenToday is the garden's calendar date; zoneGapHours compares the device with the longitude zone", () => {
    inZone("America/Los_Angeles", () => {
      // 20 Dec 2026, 20:00 in Los Angeles = 21 Dec 04:00 UTC = 21 Dec in Berlin.
      const now = new Date(Date.UTC(2026, 11, 21, 4));
      const g = gardenToday(now, BERLIN.lon);
      expect([g.getFullYear(), g.getMonth(), g.getDate()]).toEqual([2026, 11, 21]);
      expect(zoneGapHours(now, BERLIN.lon)).toBe(9);
    });
    inZone("Europe/Berlin", () => {
      expect(zoneGapHours(new Date(Date.UTC(2026, 5, 21)), BERLIN.lon)).toBe(1);
    });
  });
});

describe("nearestSample (the slider's time of day)", () => {
  it("is nearest in time, not by the clock: across the device's midnight inside the garden's day", async () => {
    const { nearestSample } = await import("@/components/site/useSiteSun");
    inZone("America/Los_Angeles", () => {
      // Berlin's 21 June runs from 19:43 to 12:33 the next morning on this device.
      const path = getSunPath(new Date(2026, 5, 21, 12), BERLIN.lat, BERLIN.lon);
      const midnight = path.findIndex((s) => s.time.getHours() === 0 && s.time.getMinutes() === 0);
      expect(midnight).toBeGreaterThan(0);
      // 23:58 on the device: two minutes before the 00:00 sample, fifteen after 23:45.
      const at = path[midnight].time.getTime() - 2 * 60_000;
      expect(nearestSample(path, at)).toBe(midnight);
    });
  });
});

describe("sunToday (the sun layer's Today)", () => {
  const ymd = (d: Date) => [d.getFullYear(), d.getMonth() + 1, d.getDate()];

  it("Madrid at 00:30 CEST on 22 June is 22 June (civil midnight, though the mean solar time is still the 21st)", () => {
    inZone("Europe/Madrid", () => {
      const now = new Date(Date.UTC(2026, 5, 21, 22, 30));
      expect(now.getHours()).toBe(0);
      expect(ymd(gardenToday(now, -3.7))).toEqual([2026, 6, 21]);
      expect(ymd(sunToday(now, -3.7))).toEqual([2026, 6, 22]);
    });
  });

  it("far from the garden's zone it is the garden's date (Berlin seen from Los Angeles at 20:00 on 20 December)", () => {
    inZone("America/Los_Angeles", () => {
      const now = new Date(Date.UTC(2026, 11, 21, 4));
      expect(ymd(now)).toEqual([2026, 12, 20]);
      expect(ymd(sunToday(now, BERLIN.lon))).toEqual([2026, 12, 21]);
    });
  });
});
