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

describe("gradle wrapper", () => {
  it("pins the distribution with a SHA-256 checksum", () => {
    expect(props.distributionUrl).toMatch(/gradle-[\d.]+-(bin|all)\.zip$/);
    expect(props.distributionSha256Sum).toMatch(/^[0-9a-f]{64}$/);
  });
});
