/**
 * CLI runner for instapaper-cli.
 *
 * Executes the instapaper-cli binary with proper environment
 * variables and parses ndjson/json output.
 */

import { runCli, runCliWithStdin } from "./safe-shell.js";
import type { CLIResult } from "./types.js";

export class CLIRunner {
  private consumerKey: string;
  private consumerSecret: string;
  private binaryPath: string;

  constructor(consumerKey: string, consumerSecret: string, binaryPath = "instapaper-cli") {
    this.consumerKey = consumerKey;
    this.consumerSecret = consumerSecret;
    this.binaryPath = binaryPath;
  }

  /**
   * Build a minimal child env: parent PATH + HOME (so `instapaper-cli`
   * and any of its sub-tools can find their bin dir / config) + the
   * Instapaper consumer credentials we resolved at construction time.
   * Notably this does NOT pass the rest of process.env to the child.
   */
  private childEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    if (process.env["PATH"]) env["PATH"] = process.env["PATH"];
    if (process.env["HOME"]) env["HOME"] = process.env["HOME"];
    if (process.env["USERPROFILE"]) env["USERPROFILE"] = process.env["USERPROFILE"];
    if (process.env["TMPDIR"]) env["TMPDIR"] = process.env["TMPDIR"];
    env["INSTAPAPER_CONSUMER_KEY"] = this.consumerKey;
    env["INSTAPAPER_CONSUMER_SECRET"] = this.consumerSecret;
    return env;
  }

  /**
   * Run an instapaper-cli command with global and subcommand args.
   *
   * @param globalArgs - Flags before the subcommand (e.g., ["--json"])
   * @param command - The subcommand (e.g., "list", "add", "folders")
   * @param subArgs - Flags after the subcommand (e.g., ["-folder", "unread"])
   */
  async run(globalArgs: string[], command: string | string[], subArgs: string[] = []): Promise<CLIResult> {
    const cmdParts = Array.isArray(command) ? command : [command];
    const args = [...globalArgs, ...cmdParts, ...subArgs];

    try {
      const { stdout, stderr } = await runCli(this.binaryPath, args, {
        env: this.childEnv(),
        timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024, // 10MB for large exports
      });

      return { success: true, stdout: stdout.trim(), stderr: stderr.trim(), exitCode: 0 };
    } catch (err: unknown) {
      const error = err as { code?: string; exitCode?: number; stdout?: string; stderr?: string; message?: string };
      if (error.code === "ENOENT") {
        return {
          success: false,
          error: "instapaper-cli not found. Install: brew tap vburojevic/tap && brew install instapaper-cli",
          exitCode: 127,
        };
      }
      return {
        success: false,
        error: error.stderr || error.message || "Unknown error",
        stdout: error.stdout,
        stderr: error.stderr,
        exitCode: error.exitCode,
      };
    }
  }

  /**
   * Run a command, piping `stdin` text into the binary. Returns stdout on
   * success. Used by handlers that need to feed bulk input (e.g. the
   * import handler streams URLs in via stdin).
   */
  async runWithStdin(
    args: string[],
    stdin: string,
    opts: { timeout?: number } = {},
  ): Promise<CLIResult> {
    try {
      const { stdout, stderr } = await runCliWithStdin(this.binaryPath, args, stdin, {
        env: this.childEnv(),
        timeout: opts.timeout ?? 60_000,
      });
      return { success: true, stdout: stdout.trim(), stderr: stderr.trim(), exitCode: 0 };
    } catch (err: unknown) {
      const error = err as { code?: string | number; stdout?: string; stderr?: string; message?: string };
      if (error.code === "ENOENT") {
        return {
          success: false,
          error: "instapaper-cli not found. Install: brew tap vburojevic/tap && brew install instapaper-cli",
          exitCode: 127,
        };
      }
      return {
        success: false,
        error: error.code === "EPIPE"
          ? [error.message || "stdin write incomplete", error.stderr].filter(Boolean).join("\n")
          : error.stderr || error.message || "Unknown error",
        stdout: error.stdout,
        stderr: error.stderr,
        exitCode: typeof error.code === "number" ? error.code : undefined,
      };
    }
  }

  /** Run a command and parse ndjson output into an array of objects. */
  async runNdjson<T = unknown>(command: string | string[], subArgs: string[] = []): Promise<{ success: boolean; data: T[]; error?: string }> {
    const result = await this.run([], command, subArgs);
    if (!result.success) {
      return { success: false, data: [], error: result.error };
    }
    if (!result.stdout) {
      return { success: true, data: [] };
    }
    try {
      const lines = result.stdout.split("\n").filter((l) => l.trim());
      const data = lines.map((line) => JSON.parse(line) as T);
      return { success: true, data };
    } catch {
      return { success: false, data: [], error: "Invalid NDJSON output from instapaper-cli" };
    }
  }

  /** Run a command and parse JSON array output. */
  async runJson<T = unknown>(command: string | string[], subArgs: string[] = []): Promise<{ success: boolean; data: T; error?: string }> {
    const result = await this.run(["--json"], command, subArgs);
    if (!result.success) {
      return { success: false, data: null as T, error: result.error };
    }
    if (!result.stdout || result.stdout === "null") {
      return { success: true, data: [] as T };
    }
    try {
      const data = JSON.parse(result.stdout) as T;
      return { success: true, data };
    } catch {
      return { success: false, data: null as T, error: "Invalid JSON output from instapaper-cli" };
    }
  }
}
