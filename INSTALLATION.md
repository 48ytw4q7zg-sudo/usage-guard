# Magpie installation · Usage Guard

Project version: `0.2.1`.

## Discover and install from Magpie

This repository is published from its own GitHub account and uses the GitHub repository topic `magpie-plugin`. In Magpie, open **Plugins → Discover → Unofficial** and search for:

- `Usage Guard`
- `用量守护`
- `magpie-usage-guard`

Open the listing published from `48ytw4q7zg-sudo/magpie-usage-guard` and click **Install**. The Unofficial label means the listing is discovered from a public GitHub repository; it is not a Magpie endorsement.

The same GitHub repository can be installed from the Magpie CLI:

```powershell
magpie plugin add github:48ytw4q7zg-sudo/magpie-usage-guard
```

Magpie's plugin manager accepts GitHub repository specs and installs packages with its bundled Bun. It resolves declared `dependencies` but runs package installation with lifecycle scripts disabled. That is why Usage Guard does not rely on a `postinstall` script.

## What is installed automatically

Usage Guard currently has **zero external npm runtime dependencies**. Its runtime uses Node/Bun built-in modules only. Therefore:

- Magpie installs the plugin files and any future dependencies declared in `package.json`.
- The user does not need Node.js, npm, Python, pip, an external Bun download, or model files.
- There are no third-party runtime packages for this version to download; a fake installer or postinstall script would add no value and would not run in Magpie anyway.

When the page is opened for the first time:

1. Magpie loads the package's `index.mjs` host entry.
2. Usage Guard checks package identity/version, required code and UI files, Magpie page/service metadata, the runtime version and whether every declared runtime dependency can be resolved.
3. If the package passes the check, the plugin starts the local service on `127.0.0.1:3498` (or the configured port).
4. The service initializes or resumes its external archive, WAL, local service token and sync state.
5. The plugin page reaches the service through Magpie's `magpie.service` bridge.

A failed package check stops startup and tells the user to reinstall Usage Guard from Magpie Plugins. It does not continue with a partly installed package.

## Runtime and data

- Minimum compatible Magpie: `>=0.1.7926`, as declared in `package.json`.
- End users use Magpie's bundled Bun runtime; they do not install Node.js separately.
- Node.js 20+ or Bun is needed for development, tests and the offline CLI.
- The plugin requests no Magpie permissions (`magpie.permissions: []`).
- The service binds only to loopback (`127.0.0.1`).
- The external archive defaults to `~/MagpieUsageArchive` and remains outside Magpie, agent and plugin directories. Removing the plugin does not remove the archive.

Usage Guard is a usage-ledger archive and recovery guard. It does not download LLMs or use the Python/CUDA installer from the separate `magpie-privacy-ensemble` project.

## Legacy ZIP installation

Release `v0.2.0` remains available as a manual local-directory fallback. It is the previous release package; market/GitHub installation is the recommended route for the current `main` code.

1. Download `magpie-usage-guard-0.2.0.zip` from [GitHub Releases](https://github.com/48ytw4q7zg-sudo/magpie-usage-guard/releases/tag/v0.2.0).
2. Extract it to a permanent directory. That directory must directly contain `package.json` and `index.mjs`.
3. Run `magpie plugin add --yes "<extracted-folder>"`, then open Usage Guard in Magpie.

## Upgrade and uninstall

For a market-installed GitHub plugin, use Magpie's installed-plugin update action. For a local folder installation, turn it off, re-add the same folder and turn it on:

```powershell
magpie plugin off "<plugin-folder>"
magpie plugin add --yes "<plugin-folder>"
magpie plugin on "<plugin-folder>"
```

To uninstall:

```powershell
magpie plugin rm "<plugin-folder-or-name>"
```

Neither action deletes `~/MagpieUsageArchive`. Back up the external archive before deleting it manually.
