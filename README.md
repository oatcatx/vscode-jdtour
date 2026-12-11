# JDTour

Mvnin' JDT build output out of Maven's `target/` via Eclipse linked folders.

## Why JDTour?

When developing Maven projects in VS Code with **Language Support for Java™ by Red Hat (`redhat.java`)**, Eclipse JDT's background `java.autobuild` compiles `.class` files into the same `target/` directory used by CLI `mvn` commands. Running `mvn clean compile` / `mvn package` in the terminal often conflicts with JDT.LS and triggers false compilation errors in the Problems panel.

**JDTour** automatically detours JDT's build output to VS Code's external workspace storage (`storageUri`) using Eclipse linked folders:

- **Zero repository pollution**: no extra output folders are created in your Git working tree (no `.gitignore` edits required).
- **Automatic & persistent**: applies on startup and automatically re-applies after Maven project imports or `pom.xml` classpath updates.
- **Clean mirrored cache layout**: stores compiled outputs under `<workspaceStorage>/<hash>/oatcat.jdtour/targets/<root>/<module>/{classes,test-classes}` with automatic parent-folder disambiguation for multi-root workspaces.

## Requirements

- [Language Support for Java™ by Red Hat](https://marketplace.visualstudio.com/items?itemName=redhat.java) (`redhat.java`)

## Commands

Open the Command Palette (`Cmd+Shift+P` / `Ctrl+Shift+P`):

- **JDTour: Apply Output Directory** *(shown when disabled)* — enable JDTour and redirect Maven module outputs to workspace storage.
- **JDTour: Reset Output Directory** *(shown when enabled)* — disable JDTour, restore Maven modules to `target/`, and remove virtual linked folders.
- **JDTour: Show Status** — inspect per-module active state, classpath outputs, linked physical paths, and cache size (also accessible by clicking the bottom-right `JDTour` status bar item).
- **JDTour: Clean Output Cache** — clean compiled `.class` files in external workspace storage without touching your repository.

## Extension Settings

- `jdtour.enabled` *(boolean, default: `true`)*: Automatically redirect JDT Java build output directories for Maven modules in the current workspace.
- `jdtour.linkName` *(string, default: `jdtour`)*: Virtual Eclipse linked folder name inside each Maven module (stored in Eclipse workspace metadata, not created on disk in your repository).

## Notes

- JDTour redirects Eclipse JDT's `.class` compiler output (`JavaBuilder`). Maven resource filtering (`maven-resources-plugin`) and `target/generated-sources` remain controlled by m2e and your `pom.xml`.
- For best results with zero repository files modified, keep the default VS Code setting `"java.import.generatesMetadataFilesAtProjectRoot": false`.
