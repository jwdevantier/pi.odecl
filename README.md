<!--
SPDX-FileCopyrightText: 2026 Jesper Wendel Devantier <jwd@defmacro.it>

SPDX-License-Identifier: BSD-2-Clause
-->

# pi.odecl

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that browses Odin
projects and the Odin standard library by wrapping the
[`odecl`](https://github.com/jwdevantier/odecl) binary.

`odecl` uses Odin's own parser (`core:odin/parser`) to list packages, list
top-level declarations, and search declarations — producing compact, greppable
output instead of dumping the full output of a package as `odin doc` would.

## Tools

| Tool | odecl command | What it does |
|------|---------------|--------------|
| `odin_list_packages` | `odecl ls [filter]` | List packages (project + stdlib), one per line. |
| `odin_package_decls` | `odecl show <pkg>` | Compact, categorized list of a package's top-level declarations (signatures only). |
| `odin_ident_docs` | `odecl show <pkg> <ident>` | Full detail for one declaration: kind, location, signature, docstring, definition. |
| `odin_apropos` | `odecl apropos <term>` | Search declaration names across all packages (case-insensitive substring). |

All four tools accept:

- `dir` — project/scan root, passed to odecl as `-d <dir>`. Defaults to pi's
  working directory if it directly contains `.odin` files. Use it when the
  project you want to inspect is not the current working directory.
- `projectOnly` — pass `-P` to odecl to exclude the standard library.

### Package addressing

- A spec containing `:` is a stdlib address: `core:fmt`, `base:runtime`,
  `vendor:raylib`.
- Any other spec is a path relative to the scan root:
  - `.` — the package at the scan root itself
  - `foo` — the package `foo` inside the scan root
  - `foo/bar` — the package `bar` inside package `foo`

### Examples

```text
odin_list_packages({ filter: "core:" })     # all core packages
odin_list_packages({ dir: "~/proj/mylib" }) # packages in another project + stdlib
odin_package_decls({ package: "core:fmt" })        # compact decl list
odin_package_decls({ package: ".", dir: "proj" })  # root package of another project
odin_ident_docs({ package: "core:strings", ident: "scrub" })
odin_apropos({ term: "upper" })             # to_upper, encode_upper, ...
```

## Installing

The extension is a single `index.ts` in this directory. Load it one of two ways:

1. Point pi at the directory:
   ```sh
   pi -e /home/nixos/repos/odin/pi.odecl
   ```
   or add it to your `settings.json` under `extensions`:
   ```json
   { "extensions": ["/home/nixos/repos/odin/pi.odecl"] }
   ```
2. Copy/symlink it into an auto-discovered location:
   ```sh
   mkdir -p ~/.pi/agent/extensions
   ln -s /home/nixos/repos/odin/pi.odecl ~/.pi/agent/extensions/pi.odecl
   ```

### Locating the odecl binary

The extension finds `odecl` in this order:

1. `$ODECL_BIN` environment variable (full path to the odecl executable)
2. `odecl` on `PATH`

No specific filesystem layout is assumed, so it works on any OS. If neither is
found, tool calls throw a friendly error explaining how to set it.

## Notes

- `base/builtin` and `base/intrinsics` fail to parse, so their declarations are
  absent from `show`/`apropos` (odecl reports this on stderr).
- Output is truncated to 2000 lines / 50KB; when truncated, the full output is
  saved to a temp file and its path is included in the result.
