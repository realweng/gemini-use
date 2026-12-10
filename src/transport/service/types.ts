export interface ServiceInstallOptions {
  nodePath: string;
  entryScriptPath: string;
  stateDir: string;
  publicUrl?: string;
  port: number;
  host: string;
  oauth: boolean;
  pathEnv?: string;
}

export interface PlatformServiceAdapter {
  install(opts: ServiceInstallOptions): Promise<string>;
  uninstall(stateDir: string): Promise<string>;
  status(): Promise<string>;
  restart(): Promise<string>;
}

export function assertNoControlChars(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${label}: control characters (CR/LF/NUL) are not allowed.`);
  }
  return value;
}

export function escapePosixSingleQuote(value: string): string {
  return `'${assertNoControlChars(value, "POSIX shell argument").replace(/'/g, `'\\''`)}'`;
}

export function buildDaemonArgs(opts: ServiceInstallOptions): string[] {
  const args = [opts.entryScriptPath, "--daemon", opts.oauth ? "--oauth" : "--local"];
  if (opts.publicUrl) {
    args.push("--public-url", opts.publicUrl);
  }
  return args;
}
