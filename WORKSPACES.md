# Shared workspaces

A workspace is one folder that holds everything for one job: the files pulled
from a model site, the designs made from them, the sliced plates and a record
of where each file came from. The five 3D Studio apps share it:

| App | Writes | Reads |
| --- | --- | --- |
| Workspace | `workspace.json`, `sources/` (uploads, URL imports) | everything |
| Browse | `sources/` (files downloaded from model sites) | everything |
| Model | `design/` | everything |
| Slice | `slice/` | everything |
| Print | nothing (keeps its own private copy) | everything |

This file is the contract. Each app follows it in its own language; nothing
here depends on one implementation.

## Where workspaces live

All workspaces sit under one root, `/shares/workspaces` in every app. The
Workspace app offers the lab-app share `workspaces`; the other apps declare
`shares: [{ name: workspaces, mode: rw }]`. lab-app makes the root setgid with
a group of its own, so every app that mounts it is in that group.

Every app runs with umask `007`, so what one app writes the others can read
and, where the rules below allow it, replace.

Names starting with `.` at the root are not workspaces (`.trash` holds deleted
ones).

## The workspace ID

An ID is lowercase letters, digits and single hyphens, made from the job's name
and four random characters: `headphone-stand-7k2p`. It matches

```
^[a-z0-9]+(-[a-z0-9]+)*$     at most 48 characters
```

The ID never changes. Renaming a workspace changes only its display name.

## Layout

```
<root>/<id>/
  workspace.json
  log.jsonl
  sources/
  design/
  slice/
```

`workspace.json` is written only by the Workspace app, always whole (write a
temporary file in the same folder, then rename it over the old one):

```json
{ "version": 1, "id": "headphone-stand-7k2p", "name": "Headphone stand",
  "notes": "", "created": "2026-12-05T05:00:00.000Z" }
```

A folder under the root without a readable `workspace.json` is not a
workspace. Apps other than Workspace refuse it.

## File paths

Tools name a file by its path inside the workspace, such as
`sources/onami-stand.3mf` or `design/bracket/v2.step`. A path:

- is relative and uses `/`;
- starts with one of `sources/`, `design/` or `slice/`;
- has no empty, `.` or `..` parts, no part starting with `.`, and no control
  characters or backslashes;
- has at most 8 parts of at most 120 characters each.

Before reading or writing, an app checks that no part of the path, from the
workspace folder down, is a symbolic link.

An app writes only in its own folder (table above). It writes a new file under
a temporary name starting with `.` in the same folder, then renames it into
place, so a reader never sees half a file. It never replaces a file another
app wrote.

## The log

`log.jsonl` has one JSON object per line. An app appends one line, in a single
write, each time it adds, replaces or removes a file:

```json
{"time":"2026-12-05T05:01:02.000Z","app":"browse","action":"add","path":"sources/onami-stand.3mf","size":182734,"sha256":"…","source":{"site":"makerworld","id":"123","file_id":"456"}}
```

`action` is `add`, `replace` or `remove`. `source` is optional and says where
the bytes came from (a site and model, a URL, an upload, or the files a design
or slice was made from). The newest line for a path is the one that counts.

## Handing a file to Print

Print never prints a file in place. It copies the file into its own private
storage, checks the copy's SHA-256 against the newest log line for that path,
and inspects, queues and prints only that copy.
