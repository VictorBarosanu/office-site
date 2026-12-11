// apps/server/src/audit.test.ts — the advisories bun audit found (step 4) stay fixed in the lockfile
import { expect, test } from "bun:test";

// every cross-spawn the lockfile resolves, by version
const CROSS_SPAWN = /"cross-spawn@(\d+\.\d+\.\d+)"/g;

// GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f: fixed in 7.1.1. A later
// cross-spawn (bun audit fix may pick 7.1.2 one day) passes too
test("every cross-spawn in the lockfile is >=7.1.1", async () => {
  const lock = await Bun.file(
    new URL("../../../bun.lock", import.meta.url)
  ).text();
  const versions = [...lock.matchAll(CROSS_SPAWN)].map(([, version]) =>
    String(version)
  );
  expect(versions.length).toBeGreaterThan(0);
  for (const version of versions) {
    expect(`${version} ${Bun.semver.satisfies(version, ">=7.1.1")}`).toBe(
      `${version} true`
    );
  }
});
