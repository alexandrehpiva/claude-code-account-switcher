import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkForUpdate,
  listRemoteTags,
  RETRY_AFTER_FAILURE_MINUTES,
  resolveRepository,
  UpdateStatus,
} from "../src/update/check.js";
import { ExecError, type ExecPort } from "../src/update/exec-port.js";
import { DEFAULT_REPOSITORY, defaultUpdateConfig, UpdateConfigStore } from "../src/update/update-config.js";
import { MutableClock } from "./swap-helpers.js";
import { createRemote, git, release, tempDir } from "./update-support.js";

const REPOSITORY = "https://example.com/fork/cca.git";
const HOUR = 3_600_000;

/** `git ls-remote` that answers from a list of tags, or fails; counts the calls. */
class FakeRemote implements ExecPort {
  calls = 0;
  tags: string[] = ["v0.1.0", "v0.5.0"];
  offline = false;
  origin: string | null = null;
  async run(_command: string, args: readonly string[]): Promise<string> {
    if (args.includes("get-url")) {
      if (this.origin === null) throw new ExecError("git failed", 128);
      return `${this.origin}\n`;
    }
    this.calls += 1;
    if (this.offline) throw new ExecError("git failed", 128);
    return `${this.tags.map((tag) => `0000000000000000000000000000000000000000\trefs/tags/${tag}`).join("\n")}\n`;
  }
}

async function setup(installed = "0.4.0") {
  const home = await tempDir();
  const clock = new MutableClock(new Date("2026-12-14T12:00:00.000Z"));
  const remote = new FakeRemote();
  const run = (force = false, config = defaultUpdateConfig()) =>
    checkForUpdate({
      clock,
      config,
      exec: remote,
      installed,
      repository: REPOSITORY,
      cacheFile: join(home, "update-check.json"),
      force,
    });
  return { home, clock, remote, run };
}

describe("update check", () => {
  it("given a newer release tag, when checked, then it says an update is available and caches the answer", async () => {
    // Given
    const { run, home } = await setup();

    // When
    const check = await run();

    // Then
    expect(check).toMatchObject({
      status: UpdateStatus.UpdateAvailable,
      latest: "0.5.0",
      latestTag: "v0.5.0",
      source: "network",
    });
    const cache = JSON.parse(await readFile(join(home, "update-check.json"), "utf8"));
    expect(cache).toMatchObject({ repository: REPOSITORY, latestTag: "v0.5.0" });
  });

  it("given the same version as the latest tag, when checked, then it is up to date", async () => {
    // Given
    const { run } = await setup("0.5.0");

    // When / Then
    expect((await run()).status).toBe(UpdateStatus.UpToDate);
  });

  it("given a check made less than 24 hours ago, when checked again, then the network is not used", async () => {
    // Given
    const { run, remote, clock } = await setup();
    await run();
    clock.advance(23 * HOUR);

    // When
    const again = await run();

    // Then
    expect(remote.calls).toBe(1);
    expect(again).toMatchObject({ source: "cache", status: UpdateStatus.UpdateAvailable });
  });

  it("given the interval has passed, when checked, then it asks again and sees a new release", async () => {
    // Given
    const { run, remote, clock } = await setup("0.5.0");
    await run();
    remote.tags.push("v0.6.0");
    clock.advance(25 * HOUR);

    // When
    const again = await run();

    // Then
    expect(remote.calls).toBe(2);
    expect(again).toMatchObject({ status: UpdateStatus.UpdateAvailable, latest: "0.6.0" });
  });

  it("given a configured interval of 48 hours, when checked after 30 hours, then the cache still answers", async () => {
    // Given
    const { run, remote, clock } = await setup();
    const config = { ...defaultUpdateConfig(), checkIntervalHours: 48 };
    await run(false, config);
    clock.advance(30 * HOUR);

    // When
    await run(false, config);

    // Then
    expect(remote.calls).toBe(1);
  });

  it("given a fresh cache, when forced, then it asks the repository anyway", async () => {
    // Given
    const { run, remote } = await setup();
    await run();

    // When
    await run(true);

    // Then
    expect(remote.calls).toBe(2);
  });

  it("given no network and no earlier answer, when checked, then it does not fail: unknown, and not retried for a while", async () => {
    // Given
    const { run, remote, clock } = await setup();
    remote.offline = true;

    // When
    const first = await run();
    clock.advance((RETRY_AFTER_FAILURE_MINUTES - 1) * 60_000);
    const second = await run();

    // Then
    expect(first).toMatchObject({ status: UpdateStatus.Unknown, source: "none" });
    expect(second.status).toBe(UpdateStatus.Unknown);
    expect(remote.calls).toBe(1);
  });

  it("given no network after an earlier answer, when the interval has passed, then the last known answer is used", async () => {
    // Given
    const { run, remote, clock } = await setup();
    await run();
    remote.offline = true;
    clock.advance(25 * HOUR);

    // When
    const check = await run();

    // Then
    expect(check).toMatchObject({
      status: UpdateStatus.UpdateAvailable,
      source: "stale-cache",
      latest: "0.5.0",
    });
  });

  it("given a failure, when the quiet period ends, then it tries the network again", async () => {
    // Given
    const { run, remote, clock } = await setup();
    remote.offline = true;
    await run();
    remote.offline = false;
    clock.advance((RETRY_AFTER_FAILURE_MINUTES + 1) * 60_000);

    // When
    const check = await run();

    // Then
    expect(check.status).toBe(UpdateStatus.UpdateAvailable);
  });

  it("given a repository with no release tag, when checked, then it is unknown with the reason", async () => {
    // Given
    const { run, remote } = await setup();
    remote.tags = ["nightly"];

    // When
    const check = await run();

    // Then
    expect(check).toMatchObject({
      status: UpdateStatus.Unknown,
      reason: "the repository has no release tag",
    });
  });

  it("given the checks turned off, when checked, then the network is not used unless forced", async () => {
    // Given
    const { run, remote } = await setup();
    const off = { ...defaultUpdateConfig(), enabled: false };

    // When
    const quiet = await run(false, off);
    const forced = await run(true, off);

    // Then
    expect(quiet.status).toBe(UpdateStatus.Disabled);
    expect(remote.calls).toBe(1);
    expect(forced.status).toBe(UpdateStatus.UpdateAvailable);
  });

  it("given a cache written for another repository, when checked, then it is not trusted", async () => {
    // Given
    const { home, clock, remote } = await setup();
    const file = join(home, "update-check.json");
    const ask = (repository: string) =>
      checkForUpdate({
        clock,
        config: defaultUpdateConfig(),
        exec: remote,
        installed: "0.4.0",
        repository,
        cacheFile: file,
        force: false,
      });
    await ask(REPOSITORY);

    // When
    await ask("https://example.com/other/cca.git");

    // Then
    expect(remote.calls).toBe(2);
  });
});

describe("which repository is looked at", () => {
  it("given a configured repository, when resolved, then it wins", async () => {
    // Given
    const remote = new FakeRemote();
    remote.origin = "https://example.com/origin.git";

    // When / Then
    expect(await resolveRepository({ ...defaultUpdateConfig(), repository: REPOSITORY }, remote, "/x")).toBe(
      REPOSITORY,
    );
  });

  it("given a checkout whose origin is a fork, when nothing is configured, then the fork points at itself", async () => {
    // Given
    const remote = new FakeRemote();
    remote.origin = "https://github.com/someone/fork.git";

    // When / Then
    expect(await resolveRepository(defaultUpdateConfig(), remote, "/x")).toBe(
      "https://github.com/someone/fork.git",
    );
  });

  it("given no git checkout, when nothing is configured, then the public repository is used", async () => {
    // When / Then
    expect(await resolveRepository(defaultUpdateConfig(), new FakeRemote(), "/x")).toBe(DEFAULT_REPOSITORY);
  });
});

describe("real git against a local repository", () => {
  it("given a repository with release tags, when listed, then the tags come back without cloning", async () => {
    // Given
    const { bare, work } = await createRemote();
    await release(work, "0.2.0");
    await git(work, "tag", "not-a-release");
    await git(work, "push", "origin", "--tags");
    const { realExecPort } = await import("../src/update/exec-port.js");

    // When
    const tags = await listRemoteTags(realExecPort, bare);

    // Then
    expect(tags.sort()).toEqual(["not-a-release", "v0.1.0", "v0.2.0"]);
  });
});

describe("update.json", () => {
  it("given nothing saved, when loaded, then the defaults come back; saved values round-trip", async () => {
    // Given
    const home = await tempDir();
    const store = new UpdateConfigStore(join(home, "update.json"));

    // When
    const defaults = await store.load();
    await store.save({ ...defaults, repository: REPOSITORY, checkIntervalHours: 6 });

    // Then
    expect(defaults).toMatchObject({ enabled: true, repository: null, checkIntervalHours: 24 });
    expect(await store.load()).toMatchObject({ repository: REPOSITORY, checkIntervalHours: 6 });
  });
});
