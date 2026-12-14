/** Where the daemon runs, as far as the desktop channel is concerned. */
export const OsPlatform = {
  Macos: "macos",
  /** Linux inside Windows Subsystem for Linux: the desktop belongs to Windows and is reached through interop. */
  Wsl: "wsl",
  /** A Linux with its own desktop session (or none). */
  Linux: "linux",
  /** Native Windows and anything else: the switcher does not run there. */
  Unsupported: "unsupported",
} as const;
export type OsPlatform = (typeof OsPlatform)[keyof typeof OsPlatform];

export interface PlatformFacts {
  /** `process.platform`. */
  readonly platform: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Contents of `/proc/version`; null when unreadable (not Linux). */
  readonly procVersion: string | null;
}

/**
 * WSL is recognised by what WSL itself sets: the distro name, the interop socket variable, or the kernel version
 * string that names Microsoft. Nothing is guessed from other signs.
 */
export function detectOsPlatform(facts: PlatformFacts): OsPlatform {
  if (facts.platform === "darwin") return OsPlatform.Macos;
  if (facts.platform !== "linux") return OsPlatform.Unsupported;
  const hasEnv = (name: string): boolean => (facts.env[name] ?? "") !== "";
  if (hasEnv("WSL_DISTRO_NAME") || hasEnv("WSL_INTEROP")) return OsPlatform.Wsl;
  if (facts.procVersion?.toLowerCase().includes("microsoft")) return OsPlatform.Wsl;
  return OsPlatform.Linux;
}
