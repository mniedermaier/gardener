/**
 * The Gradle wrapper downloads its distribution on the first build; the
 * checksum makes it refuse a tampered or swapped zip. When the version in
 * distributionUrl changes, the sum has to change with it (official value:
 * https://services.gradle.org/distributions/gradle-<version>-<bin|all>.zip.sha256).
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

const props = Object.fromEntries(
  readFileSync("android/gradle/wrapper/gradle-wrapper.properties", "utf8")
    .split("\n")
    .filter((l) => l.includes("=") && !l.startsWith("#"))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
);

/** Version and official checksum, changed together (a version bump fails here until the sum follows). */
const PINNED = {
  zip: "gradle-9.8.2-all.zip",
  sha256: "a1bb7e9651ef09e4cd9a62d471564e0ee23b5757e5f21fd7358d7cfc21018fdf",
};

describe("gradle wrapper", () => {
  it("pins the distribution with its official SHA-256 checksum", () => {
    expect(props.distributionUrl.endsWith(`/${PINNED.zip}`)).toBe(true);
    expect(props.distributionSha256Sum).toBe(PINNED.sha256);
  });
});
