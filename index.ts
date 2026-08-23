// SPDX-FileCopyrightText: 2026 Jesper Wendel Devantier <jwd@defmacro.it>
//
// SPDX-License-Identifier: BSD-2-Clause

// pi.odecl — a pi extension that browses Odin projects and the Odin standard
// library by wrapping the `odecl` binary (see ~/repos/odin/odecl).
//
// The old `odin_package_docs` tool dumped a COMPLETE, verbose listing of every
// definition in a package (via `odin doc`), which was far too much for the LLM.
// odecl's `show` command produces the same info in a compact, greppable form,
// and `show <pkg> <ident>` gives the full detail for a single declaration only
// when you actually need it.
//
// Tools (each maps 1:1 to an odecl command):
//   1. odin_list_packages  ->  odecl ls [filter]          list packages
//   2. odin_package_decls  ->  odecl show <pkg>           compact declaration list
//   3. odin_ident_docs     ->  odecl show <pkg> <ident>   detail for one declaration
//   4. odin_apropos        ->  odecl apropos <term>       search declaration names
//
// All four accept an optional `dir` (scan root; defaults to pi's working
// directory, passed through as `-d <dir>`) and an optional `projectOnly`
// (`-P`, exclude the stdlib).

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtemp, writeFile } from "node:fs/promises";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  type TruncationResult,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";

const baseDir = dirname(fileURLToPath(import.meta.url));

// ── odecl binary resolution ────────────────────────────────────────────────
// Resolution order: $ODECL_BIN -> `odecl` on PATH. No filesystem layout is
// assumed (this extension is meant to be distributed). Cached after first
// success.

let cachedOdeclPath: string | null = null;

function odeclPath(): string {
  if (cachedOdeclPath) return cachedOdeclPath;

  if (process.env.ODECL_BIN) {
    cachedOdeclPath = process.env.ODECL_BIN;
    return cachedOdeclPath;
  }

  const which = spawnSync("which", ["odecl"], { encoding: "utf8" });
  if (which.status === 0 && which.stdout.trim()) {
    cachedOdeclPath = which.stdout.trim();
    return cachedOdeclPath;
  }

  throw new Error(
    "odecl binary not found. Set ODECL_BIN to the path of the odecl executable, " +
      "or ensure `odecl` is on your PATH.",
  );
}

// ── shared execution helpers ───────────────────────────────────────────────

interface OdeclRun {
  stdout: string;
  stderr: string;
  status: number | null;
  cmd: string;
}

interface OdeclDetails {
  ok: boolean;
  cmd: string;
  exitCode: number | null;
  lineCount: number;
  truncated?: boolean;
  fullOutputPath?: string;
}

/**
 * Run odecl with the given subcommand + args. A `dir` param becomes `-d <abs>`
 * (resolved against the pi working dir so relative paths work); `projectOnly`
 * becomes `-P`.
 */
function runOdecl(
  subcommand: string[],
  opts: { dir?: string; projectOnly?: boolean; cwd: string },
): OdeclRun {
  const args: string[] = [];
  if (opts.dir) args.push("-d", resolve(opts.cwd, opts.dir));
  if (opts.projectOnly) args.push("-P");
  args.push(...subcommand);

  const bin = odeclPath(); // throws if not found
  const res = spawnSync(bin, args, {
    encoding: "utf8",
    cwd: opts.cwd,
    maxBuffer: 256 * 1024 * 1024,
  });
  return {
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    status: res.status,
    cmd: `${bin} ${args.join(" ")}`,
  };
}

/** Build the tool result: truncate, save full copy, produce details. */
async function buildResult(run: OdeclRun, emptyText: string): Promise<{ content: { type: "text"; text: string }[]; details: OdeclDetails }> {
  const details: OdeclDetails = {
    ok: run.status === 0,
    cmd: run.cmd,
    exitCode: run.status,
    lineCount: 0,
  };

  // odecl-reported problem (bad package, unknown identifier, ...): return the
  // message as text so the agent can read it and retry, rather than a hard
  // error.
  if (run.status !== 0 && !run.stdout.trim()) {
    const msg = run.stderr.trim() || `odecl exited with status ${run.status}`;
    return { content: [{ type: "text", text: msg }], details };
  }

  let text = run.stdout;
  if (!text.trim()) text = run.stderr.trim() || emptyText;
  details.lineCount = text.split("\n").filter((l) => l.trim()).length;

  const truncation: TruncationResult = truncateHead(text, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });

  if (truncation.truncated) {
    const dir = await mkdtemp(join(tmpdir(), "pi-odecl-"));
    const fullPath = join(dir, "output.txt");
    await writeFile(fullPath, text, "utf8");
    details.truncated = true;
    details.fullOutputPath = fullPath;
    const omitted = truncation.totalLines - truncation.outputLines;
    text =
      truncation.content +
      `\n\n[Output truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines` +
      ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).` +
      ` ${omitted} lines omitted. Full output saved to: ${fullPath}]`;
  }

  return { content: [{ type: "text", text }], details };
}

// ── shared renderers (lightweight TUI) ─────────────────────────────────────

function renderCallLine(theme: any, cmd: string, detail: string) {
  let text = theme.fg("toolTitle", theme.bold(`odecl ${cmd} `));
  text += theme.fg("accent", detail);
  return new Text(text, 0, 0);
}

function renderResultLine(result: any, { expanded, isPartial }: any, theme: any, label: string) {
  if (isPartial) return new Text(theme.fg("warning", "Running odecl..."), 0, 0);
  const details = result.details as OdeclDetails | undefined;

  if (!details || details.ok === false) {
    const first = result.content?.[0]?.text ?? "";
    const oneLine = first.split("\n").find((l: string) => l.trim()) ?? "no output";
    return new Text(theme.fg("warning", `${label}: ${oneLine}`), 0, 0);
  }

  let text = theme.fg("success", `✓ ${details.lineCount} lines`);
  if (details.truncated) text += theme.fg("warning", " (truncated)");

  if (expanded && result.content?.[0]?.type === "text") {
    const lines = result.content[0].text.split("\n").slice(0, 20);
    for (const line of lines) text += `\n${theme.fg("dim", line)}`;
    if (result.content[0].text.split("\n").length > 20) {
      text += `\n${theme.fg("muted", "...")}`;
    }
  }
  return new Text(text, 0, 0);
}

// ── extension entry point ──────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  const dirParam = {
    dir: Type.Optional(
      Type.String({
        description:
          "Project/scan root directory, passed to odecl as `-d <dir>`. Defaults to pi's " +
          "working directory if it directly contains .odin files. Use this when the project " +
          "you want to inspect is not the current working directory.",
      }),
    ),
  };
  const projectOnlyParam = {
    projectOnly: Type.Optional(
      Type.Boolean({
        description:
          "If true, search only the project and exclude the standard library " +
          "(passes `-P` to odecl).",
      }),
    ),
  };

  // 1. odin_list_packages -> odecl ls [filter]
  pi.registerTool({
    name: "odin_list_packages",
    label: "List Odin Packages",
    description:
      "List Odin packages (project packages plus the standard library), one per line as " +
      "<collection>:<relpath> for stdlib (e.g. core:fmt, core:strings, base:runtime, vendor:cgltf) " +
      "and plain relative paths for the project's own packages. " +
      "Optionally pass `filter` for a case-sensitive PREFIX filter (e.g. 'core:' shows only core packages). " +
      "Output is truncated to 2000 lines / 50KB; the full list is saved to a temp file when truncated.",
    promptSnippet: "List Odin packages (project + stdlib), optionally prefix-filtered",
    promptGuidelines: [
      "Use odin_list_packages to discover which Odin packages exist (project and stdlib) before guessing an import path.",
    ],
    parameters: Type.Object({
      ...dirParam,
      ...projectOnlyParam,
      filter: Type.Optional(
        Type.String({
          description: "Optional case-sensitive PREFIX filter for the package list (e.g. 'core:', 'strings').",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const args = ["ls"];
      if (params.filter) args.push(params.filter);
      const run = runOdecl(args, { dir: params.dir, projectOnly: params.projectOnly, cwd: ctx.cwd });
      return buildResult(run, "No packages.");
    },
    renderCall(args: any, theme: any) {
      return renderCallLine(theme, "ls", args.filter ? `"${args.filter}"` : "all packages");
    },
    renderResult(result: any, options: any, theme: any) {
      return renderResultLine(result, options, theme, "ls");
    },
  } as ToolDefinition);

  // 2. odin_package_decls -> odecl show <pkg>
  pi.registerTool({
    name: "odin_package_decls",
    label: "Odin Package Declarations",
    description:
      "List the top-level declarations of one Odin package as a compact, categorized listing " +
      "(constants, variables, procedures, proc groups, types) — signatures only, no prose. " +
      "This replaces the old verbose full-doc dump: for a single declaration's full detail " +
      "(docstring, signature, definition), use odin_ident_docs. " +
      "`package` is a stdlib address like core:fmt or core:strings, or a path relative to the scan root: " +
      "'.' for the root package itself, 'foo' or 'foo/bar' for sub-packages. " +
      "Output is truncated to 2000 lines / 50KB; the full listing is saved to a temp file when truncated.",
    promptSnippet: "Show the compact declaration list of one Odin package",
    promptGuidelines: [
      "Use odin_package_decls to get the actual signatures/types/constants of an Odin package before calling its API, instead of guessing.",
    ],
    parameters: Type.Object({
      package: Type.String({
        description:
          "Package to show: stdlib address (e.g. 'core:fmt', 'base:runtime', 'vendor:cgltf') or a path " +
          "relative to the scan root ('.', 'foo', 'foo/bar').",
      }),
      ...dirParam,
      ...projectOnlyParam,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const run = runOdecl(["show", params.package], { dir: params.dir, projectOnly: params.projectOnly, cwd: ctx.cwd });
      return buildResult(run, `No declarations in ${params.package}.`);
    },
    renderCall(args: any, theme: any) {
      return renderCallLine(theme, "show", args.package);
    },
    renderResult(result: any, options: any, theme: any) {
      return renderResultLine(result, options, theme, "show");
    },
  } as ToolDefinition);

  // 3. odin_ident_docs -> odecl show <pkg> <ident>
  pi.registerTool({
    name: "odin_ident_docs",
    label: "Odin Identifier Docs",
    description:
      "Show detailed information about ONE declaration (identifier) in an Odin package: its kind, " +
      "source location, procedure signature, docstring, and definition — as produced by " +
      "`odecl show <pkg> <ident>`. `ident` is matched case-insensitively. " +
      "`package` is a stdlib address like core:strings or a path relative to the scan root ('.', 'foo/bar'). " +
      "Use this after odin_package_decls to drill into a specific procedure/type/constant.",
    promptSnippet: "Show full docs (signature, docstring, definition) for one Odin identifier",
    promptGuidelines: [
      "Use odin_ident_docs to get the full docstring, signature and definition of a specific Odin procedure/type/constant.",
    ],
    parameters: Type.Object({
      package: Type.String({
        description:
          "Package containing the identifier: stdlib address (e.g. 'core:strings') or path relative to the scan root ('.', 'foo/bar').",
      }),
      ident: Type.String({
        description: "Name of the declaration to show (case-insensitive), e.g. 'scrub', 'to_upper', 'println'.",
      }),
      ...dirParam,
      ...projectOnlyParam,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const run = runOdecl(["show", params.package, params.ident], { dir: params.dir, projectOnly: params.projectOnly, cwd: ctx.cwd });
      return buildResult(run, `No declaration named '${params.ident}' in ${params.package}.`);
    },
    renderCall(args: any, theme: any) {
      return renderCallLine(theme, "show", `${args.package} ${args.ident}`);
    },
    renderResult(result: any, options: any, theme: any) {
      return renderResultLine(result, options, theme, "ident");
    },
  } as ToolDefinition);

  // 4. odin_apropos -> odecl apropos <term>
  pi.registerTool({
    name: "odin_apropos",
    label: "Search Odin Identifiers",
    description:
      "Search for declaration names that (partially) match a term across all packages " +
      "(project + stdlib), grouped by package. Case-insensitive substring match, so 'upper' finds " +
      "'to_upper' (core:strings), 'encode_upper' (core:encoding/hex), etc. " +
      "Use it to locate a procedure/type/constant when you know part of its name but not its package. " +
      "Output is truncated to 2000 lines / 50KB; the full results are saved to a temp file when truncated.",
    promptSnippet: "Search Odin declaration names across all packages (substring match)",
    promptGuidelines: [
      "Use odin_apropos to find where an Odin identifier lives when you only know part of its name.",
    ],
    parameters: Type.Object({
      term: Type.String({
        description: "Substring to search for in declaration names (case-insensitive), e.g. 'upper', 'alloc', 'utf8'.",
      }),
      ...dirParam,
      ...projectOnlyParam,
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const run = runOdecl(["apropos", params.term], { dir: params.dir, projectOnly: params.projectOnly, cwd: ctx.cwd });
      return buildResult(run, `No declarations match '${params.term}'.`);
    },
    renderCall(args: any, theme: any) {
      return renderCallLine(theme, "apropos", `"${args.term}"`);
    },
    renderResult(result: any, options: any, theme: any) {
      return renderResultLine(result, options, theme, "apropos");
    },
  } as ToolDefinition);
}
