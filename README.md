# Muse

Local-first desktop visual library built with Electron, React, TypeScript and SQLite.

> Source code is published without an open-source license. No permission is granted to redistribute or sell Muse without the copyright holder's authorization.

## Development

```bash
npm install
npm run dev
```

`npm run dev` opens Muse in an Electron desktop window. The renderer is not supported as a standalone website.

## Paste images

Copy an image or screenshot in another application, switch to the Muse Gallery,
and press **Ctrl+V** (macOS: **Cmd+V**) or choose **Edit → Paste**. Muse saves the
image to the Library, generates thumbnails, and places it in the currently open
folder. On Windows, copied image files (including multiple files) keep their
original filenames and formats. Paste inside search fields and chat inputs
continues to edit text. The shortcut applies while Muse is focused.

## Verification and packaging

```bash
npm test
npm run build
npm run dist:win
npm run dist:mac
```

Windows artifacts are written to `release/`. macOS artifacts must be built and signed on macOS.

The bundled Codex runtime is intentionally not stored in Git. Before producing a Windows distribution, install Codex Desktop or set `MUSE_CODEX_RUNTIME_DIR`, then run `npm run prepare:codex-runtime`.

## Browser extension

```bash
npm run build:extension
```

Load `release/browser-extension` as an unpacked Manifest V3 extension in Chrome or Edge during development. See [browser-extension/README.md](browser-extension/README.md) for the connection and permission model.

## Library layout

```text
Muse Library/
├── muse.db
├── originals/
├── thumbnails/
├── cache/
└── backups/
```

Existing Libraries using `muse.sqlite3` remain supported.

## Library backup, migration and incremental merge

Muse stores originals and all organization state inside one Library. Use **Settings → Library 备份与同步 → 备份整个 Library** before moving to another computer. The backup contains:

- original image files;
- the SQLite snapshot with folders, folder membership, tags, favorites, Smart Collections, AI metadata, web provenance and local embeddings;
- thumbnails required for an immediately usable Gallery.

On the other computer, install Muse and choose **打开已有 Library** when you want to replace the current Library completely. Managed absolute paths are rebased automatically when the Library is moved to another directory or drive. Cache and nested historical backups are intentionally not copied.

Choose **只备份新增素材** and select a destination. Muse checks completed backups directly inside that folder. Each drive has independent history. If a package disappears, the next increment includes its uncovered originals. A legacy v1 full backup is recognized automatically when it shares active, available images with this Library. At a new location you can choose an existing full backup as a reference, make a full backup there, or cancel. Keep the reference accessible for subsequent checks.

Full backups include the trash. Increments contain only new active originals and their associated folders, tags, notes, video durations, AI data, sources and available thumbnails. Missing or empty originals and trashed assets remain eligible after restoration. Changes to existing photos, deletions and Library-wide settings require a fresh full backup.

Keep the full backup and subsequent increments. Open the full Library first, then merge each increment in order. An increment is a self-contained merge source, and cannot be opened as a Library. Muse checks both the v2 manifest and the internal database marker and ignores unfinished exports.

To add a backup to an existing Library on another computer, choose **Settings → Library 备份与同步 → 合并另一份 Library**. Muse compares the SHA-256 content hash of every original image, copies new images, repairs missing originals, and merges notes, folders, tags, favorites, ratings, sources and AI metadata for duplicates. The same Library can be merged repeatedly: already imported images and relationships are skipped, and Muse creates a database restore point under `backups/` before each merge.

Repeat the same process in the other direction when you want to bring the combined changes back. Do not open the same SQLite Library from two computers at the same time through a cloud-synced folder.

> A Muse folder shown in the sidebar is database-backed organization. Copying only `originals/` does not preserve it; migrating the complete Library does.

## Smart Collections

> Smart Collection is a saved query, not a folder.

> Smart Collection membership is derived from asset metadata and rules. It is never manually maintained.

> SQLite is the source of truth.

Rules are stored in `smart_collections` and `smart_collection_rules`. The Main Process validates each discriminated rule, compiles whitelisted fields/operators into parameterized SQL, and executes that predicate together with Gallery sorting and pagination. No asset membership table is created.
