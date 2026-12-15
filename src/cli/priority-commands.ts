import { type Command, Option } from "commander";
import {
  type PriorityAppDeps,
  type PriorityEndPayload,
  type PriorityStartPayload,
  runPriorityExtend,
  runPriorityStart,
  runPriorityStop,
} from "../app/priority-app.js";
import { EVENTS_FORMAT, isStructured, runAppCommand } from "../app/session.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { hoursMinutes } from "../auto/priority-messages.js";
import { type PriorityStatus, priorityStatus } from "../auto/priority-status.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import { createSwapRuntime, type LiveFlags, type SwapCliDeps } from "./swap-commands.js";

const MS_PER_SECOND = 1000;

export interface PriorityCliDeps extends SwapCliDeps {
  /** Runs `ps`/`lsof` to find the folders of the open sessions. Default: the real one. */
  readonly commandRunner?: CommandRunner;
  /** Time zone of the times printed for people. Default: UTC. */
  readonly timeZone?: string;
}

interface AppFlags {
  json?: boolean;
  events?: string;
  confirmTimeout?: string;
}

const eventsOption = (): Option =>
  new Option(
    "--events <format>",
    "app mode: event lines on stdout, the owner's confirmation read from standard input (see docs/APP-PROTOCOL.md)",
  ).choices([EVENTS_FORMAT]);

function withAppOptions(command: Command): Command {
  return command
    .option("--json", "print one JSON object; a failure is an error envelope")
    .addOption(eventsOption())
    .option("--confirm-timeout <seconds>", "app mode: how long to wait for the confirmation (default 120)");
}

/** The lines `priority status` prints for people. */
export function describeStatus(status: PriorityStatus, zone: string): string[] {
  const entry = status.priority;
  if (entry === null) {
    const last = status.lastEnd;
    return [
      "No priority is running.",
      ...(last === null
        ? []
        : [`The last one (${last.accountId}) ended at ${formatInstant(last.at, zone)}: ${last.reason}.`]),
    ];
  }
  if (status.expired === true) {
    return [
      `The priority of ${entry.label} passed its deadline at ${formatInstant(entry.until, zone)}; it is not in force and ends on the next check.`,
    ];
  }
  const lines = [
    `Priority of ${entry.label}: ${entry.phase}. ${hoursMinutes(entry.remainingSeconds * MS_PER_SECOND)} left, ends at ${formatInstant(entry.until, zone)}.`,
  ];
  if (entry.waiting !== null) lines.push(`It waits (${entry.waiting.kind}): ${entry.waiting.detail}.`);
  if (entry.relayingTo !== null) {
    lines.push(
      `The slot is on ${entry.relayingTo} meanwhile${entry.returnAt === null ? "" : `; the priority comes back at ${formatInstant(entry.returnAt, zone)}`}.`,
    );
  }
  if (status.expiringElsewhere !== null) {
    const other = status.expiringElsewhere;
    lines.push(
      `The week of ${other.accountId} is about to expire with ${other.weekLeftPercent}% left${other.resetsAt === null ? "" : ` (resets at ${formatInstant(other.resetsAt, zone)})`}.`,
    );
  }
  return lines;
}

/**
 * `cca priority start|stop|extend|status`: keeps one account in the slot for a limited time, over the normal rule
 * (docs/APP-PROTOCOL.md, "Priority").
 */
export function registerPriorityCommands(program: Command, deps: PriorityCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const zone = deps.timeZone ?? DEFAULT_TIME_ZONE;
  const appDeps = (): PriorityAppDeps => ({
    runtime,
    commands: deps.commandRunner ?? realCommandRunner,
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
    timeZone: zone,
  });
  const priority = program
    .command("priority")
    .description("Keeps one account in the slot for a limited time, over the normal rule.");

  withAppOptions(
    priority
      .command("start <id>")
      .description(
        "Puts the account in the slot now and keeps it there for hh:mm, until its 5 h window is full or the week runs out.",
      )
      .requiredOption("--for <hh:mm>", "how long, from now: 00:15 to 72:00")
      .option("--stop-at <percent>", "percent of the 5 h window at which the account is let go (default 100)")
      .option("--live", "confirms this is the real account, with you present"),
  ).action(async (id: string, options: { for: string; stopAt?: string } & LiveFlags & AppFlags) => {
    await runAppCommand<PriorityStartPayload>(
      runtime.app,
      options,
      (app) =>
        runPriorityStart(appDeps(), app, {
          id,
          forText: options.for,
          stopAtText: options.stopAt,
          live: options.live === true,
        }),
      (payload) => [
        payload.replaced === null
          ? "Priority started."
          : `Priority started; it replaced the one of ${payload.replaced}.`,
        ...describeStatus(payload, zone),
      ],
    );
  });

  withAppOptions(
    priority
      .command("stop")
      .description("Ends the priority. The slot stays where it is; the normal rule decides."),
  ).action(async (options: AppFlags) => {
    await runAppCommand<PriorityEndPayload>(
      runtime.app,
      options,
      (app) => runPriorityStop(appDeps(), app),
      (payload) => [
        payload.ended === null ? "No priority was running." : "Priority ended.",
        ...describeStatus(payload, zone),
      ],
    );
  });

  withAppOptions(
    priority
      .command("extend")
      .description("Moves the end of the priority later, never past 72:00 from now.")
      .requiredOption("--by <hh:mm>", "how much longer"),
  ).action(async (options: { by: string } & AppFlags) => {
    await runAppCommand<PriorityStatus>(
      runtime.app,
      options,
      (app) => runPriorityExtend(appDeps(), app, options.by),
      (payload) => describeStatus(payload, zone),
    );
  });

  priority
    .command("status")
    .description("Shows the priority in force, if any (read-only).")
    .option("--json", "stable JSON output")
    .action(async (options: { json?: boolean }) => {
      const status = await priorityStatus({ paths: runtime.context().paths, clock: runtime.app.clock });
      if (isStructured(options)) runtime.io.out(JSON.stringify(status, null, 2));
      else for (const line of describeStatus(status, zone)) runtime.io.out(line);
    });
}
