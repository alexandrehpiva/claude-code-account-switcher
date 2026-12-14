import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type LoginChild,
  type LoginRequest,
  type LoginSpawner,
  START_FAILED,
} from "../src/app/login-driver.js";
import { CONFIG_DIR_ENV } from "../src/launcher/constants.js";
import { SLOT_SERVICE } from "../src/swap/constants.js";
import { folderCredentialService } from "../src/swap/identity.js";
import { type FictionalAccount, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

/** What one simulated `claude auth login` does. */
export interface LoginBehavior {
  /** The account the person signs in as; null = the login writes nothing. */
  readonly account: FictionalAccount | null;
  /** Text printed before anything else (the sign-in address). */
  readonly output?: readonly string[];
  /** Wait for a line on standard input (the code) before finishing. */
  readonly waitForCode?: boolean;
  readonly exitCode?: number;
  /** Never finish by itself: only a kill ends it. */
  readonly hang?: boolean;
  /** The process cannot be started at all. */
  readonly startFails?: boolean;
}

export interface LoginCall {
  readonly request: LoginRequest;
  readonly folder: string;
  readonly codes: string[];
  killed: boolean;
}

export const SIGN_IN_URL = "https://login.example.invalid/authorize?state=fictional-state";

/**
 * A simulation of `claude auth login` without a terminal: prints an address, optionally reads a code from standard
 * input, and writes the credential and the identity into the folder named by CLAUDE_CONFIG_DIR, like the real one
 * does (the credential in the folder's Keychain item, the identity in its `.claude.json`). [The real behavior is
 * not verified; this is the shape the driver assumes.]
 */
export function fakeLogin(lab: Lab, script: (call: number) => LoginBehavior) {
  const calls: LoginCall[] = [];
  const spawner: LoginSpawner = (request) => {
    const behavior = script(calls.length);
    const folder = request.env[CONFIG_DIR_ENV] ?? "";
    const call: LoginCall = { request, folder, codes: [], killed: false };
    calls.push(call);
    const listeners: ((text: string) => void)[] = [];
    let release: (code: number) => void = () => undefined;
    const exit = new Promise<number>((resolve) => {
      release = resolve;
    });
    const finish = async (): Promise<void> => {
      if (behavior.account !== null && (behavior.exitCode ?? 0) === 0) {
        await mkdir(folder, { recursive: true });
        await writeFile(
          join(folder, ".claude.json"),
          JSON.stringify({ oauthAccount: behavior.account.oauthAccount }),
        );
        await lab.keychain.write(
          folderCredentialService(SLOT_SERVICE, folder),
          KEYCHAIN_ACCOUNT,
          behavior.account.credential(1),
        );
      }
      release(behavior.exitCode ?? 0);
    };
    if (behavior.startFails === true) {
      release(START_FAILED);
    } else {
      queueMicrotask(() => {
        setTimeout(() => {
          for (const text of behavior.output ?? [`Open this page to sign in: ${SIGN_IN_URL}\n`]) {
            for (const listener of listeners) listener(text);
          }
          if (behavior.hang !== true && behavior.waitForCode !== true) void finish();
        }, 0);
      });
    }
    const child: LoginChild = {
      onOutput: (listener) => {
        listeners.push(listener);
      },
      writeLine: (text) => {
        call.codes.push(text);
        if (behavior.waitForCode === true) void finish();
      },
      kill: () => {
        call.killed = true;
        release(143);
      },
      exit,
    };
    return child;
  };
  return { spawner, calls };
}
