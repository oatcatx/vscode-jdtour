package jdtour;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import org.eclipse.core.resources.IFolder;
import org.eclipse.core.resources.IProject;
import org.eclipse.core.resources.IResource;
import org.eclipse.core.resources.IWorkspace;
import org.eclipse.core.resources.ResourcesPlugin;
import org.eclipse.core.runtime.CoreException;
import org.eclipse.core.runtime.IPath;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.IStatus;
import org.eclipse.core.runtime.QualifiedName;
import org.eclipse.core.runtime.Status;
import org.eclipse.jdt.core.IClasspathEntry;
import org.eclipse.jdt.core.IJavaProject;
import org.eclipse.jdt.core.JavaCore;
import org.eclipse.jdt.ls.core.internal.IDelegateCommandHandler;

public final class Handler implements IDelegateCommandHandler {
  private static final String BUNDLE_ID = "jdtour";
  private static final String CMD_CONFIGURE = "jdtour.configure";
  private static final String CMD_STATUS = "jdtour.status";
  private static final String STANDARD_OUTPUT_DIR = "target";
  private static final String DEFAULT_LINK_NAME = "jdtour";
  private static final List<String> SUFFIXES = List.of("classes", "test-classes");

  private static final QualifiedName LINK_NAME_KEY = new QualifiedName(BUNDLE_ID, "linkName");

  private enum LinkStatus {
    UNCHANGED,
    UPDATED,
    CONFLICT
  }

  private static void validateDirectoryName(String name, boolean allowTarget) {
    if (name == null || name.isBlank()) {
      throw new IllegalArgumentException("Output link name must not be empty.");
    }
    if (STANDARD_OUTPUT_DIR.equals(name)) {
      if (allowTarget) {
        return;
      }
      throw new IllegalArgumentException("Link name must not be 'target'.");
    }
    if (name.startsWith(".")
        || name.contains("/")
        || name.contains("\\")
        || name.contains(":")) {
      throw new IllegalArgumentException(
          "Use a single folder name without '/', '\\', ':' or a leading '.' (e.g. 'jdtour').");
    }
  }

  private static Path normalizePath(Path path) {
    try {
      return path.toRealPath();
    } catch (Exception ignored) {
      return path.toAbsolutePath().normalize();
    }
  }

  private static Path parseCacheRoot(Object arg) {
    if (arg == null) {
      return null;
    }
    String raw = arg.toString().trim();
    if (raw.isEmpty()) {
      return null;
    }
    return Path.of(raw).toAbsolutePath().normalize();
  }

  private static List<Path> parseRoots(List<Object> args, int skipCount) {
    return args.stream()
        .skip(skipCount)
        .filter(Objects::nonNull)
        .map(Object::toString)
        .map(Path::of)
        .map(Handler::normalizePath)
        .distinct()
        .toList();
  }

  private static Path suffixPath(Path path, int depth) {
    int count = path.getNameCount();
    if (count == 0) {
      return Path.of("workspace");
    }
    if (depth <= count) {
      return path.subpath(count - depth, count);
    }
    Path rootComponent = path.getRoot();
    String drive =
        rootComponent == null
            ? "root"
            : rootComponent.toString().replaceAll("[^a-zA-Z0-9._-]", "");
    if (drive.isBlank()) {
      drive = "root";
    }
    return Path.of(drive).resolve(path.subpath(0, count));
  }

  static Map<Path, Path> computeRootPrefixes(List<Path> roots) {
    List<Path> uniqueRoots = roots.stream().distinct().toList();
    Map<Path, Integer> depths = new LinkedHashMap<>();
    for (Path root : uniqueRoots) {
      depths.put(root, 1);
    }

    while (true) {
      Map<Path, List<Path>> groups = new LinkedHashMap<>();
      for (Path root : uniqueRoots) {
        Path prefix = suffixPath(root, depths.get(root));
        groups.computeIfAbsent(prefix, k -> new ArrayList<>()).add(root);
      }

      boolean expanded = false;
      for (List<Path> group : groups.values()) {
        if (group.size() <= 1) {
          continue;
        }
        for (Path root : group) {
          int currentDepth = depths.get(root);
          int maxDepth = root.getNameCount() + (root.getRoot() != null ? 1 : 0);
          if (currentDepth < maxDepth) {
            depths.put(root, currentDepth + 1);
            expanded = true;
          }
        }
      }
      if (!expanded) {
        break;
      }
    }

    Map<Path, Path> result = new LinkedHashMap<>();
    for (Path root : uniqueRoots) {
      result.put(root, suffixPath(root, depths.get(root)));
    }
    return result;
  }

  static Path externalModuleDir(
      Path cacheRoot, Path projectLocation, List<Path> roots, Map<Path, Path> rootPrefixes) {
    Path matchedRoot =
        roots.stream()
            .filter(projectLocation::startsWith)
            .max(Comparator.comparingInt(Path::getNameCount))
            .orElse(null);
    if (matchedRoot == null) {
      throw new IllegalStateException("Project is outside workspace roots: " + projectLocation);
    }
    Path prefix = rootPrefixes.getOrDefault(matchedRoot, suffixPath(matchedRoot, 1));
    Path relative = matchedRoot.relativize(projectLocation);
    Path target = cacheRoot.resolve(prefix);
    if (!relative.toString().isEmpty()) {
      target = target.resolve(relative);
    }
    return target.normalize();
  }

  private static List<IProject> findMatchingProjects(IWorkspace workspace, List<Path> roots)
      throws CoreException {
    List<IProject> matched = new ArrayList<>();
    for (IProject project : workspace.getRoot().getProjects()) {
      if (!project.isAccessible()
          || project.getLocation() == null
          || !project.hasNature("org.eclipse.m2e.core.maven2Nature")
          || !project.hasNature(JavaCore.NATURE_ID)) {
        continue;
      }
      Path location = normalizePath(project.getLocation().toFile().toPath());
      if (roots.stream().noneMatch(location::startsWith)) {
        continue;
      }
      matched.add(project);
    }
    matched.sort(Comparator.comparing(IProject::getName));
    return matched;
  }

  private static Set<String> knownDirectories(IProject project, String targetDir)
      throws CoreException {
    Set<String> dirs = new LinkedHashSet<>();
    dirs.add(STANDARD_OUTPUT_DIR);
    dirs.add(DEFAULT_LINK_NAME);
    if (targetDir != null && !targetDir.isBlank()) {
      dirs.add(targetDir);
    }
    String recorded = project.getPersistentProperty(LINK_NAME_KEY);
    if (recorded != null && !recorded.isBlank()) {
      dirs.add(recorded);
    }
    return dirs;
  }

  static IPath outputPath(IPath base, IPath old, Set<String> knownDirs, String directory) {
    if (old == null) {
      return null;
    }
    for (String suffix : SUFFIXES) {
      for (String candidate : knownDirs) {
        if (base.append(candidate).append(suffix).equals(old)) {
          return base.append(directory).append(suffix);
        }
      }
    }
    return old;
  }

  private static boolean matchesDirectory(IPath base, IPath path, String directory) {
    if (path == null) {
      return false;
    }
    for (String suffix : SUFFIXES) {
      if (base.append(directory).append(suffix).equals(path)) {
        return true;
      }
    }
    return false;
  }

  private static String relativeToProject(IPath base, IPath path) {
    if (path == null) {
      return "";
    }
    if (base.isPrefixOf(path)) {
      return path.makeRelativeTo(base).toString();
    }
    return path.toString();
  }

  private static boolean pointsToSamePath(IFolder folder, Path expectedDir) {
    if (expectedDir == null) {
      return true;
    }
    Path normalizedExpected = normalizePath(expectedDir);
    IPath loc = folder.getLocation();
    if (loc != null) {
      return normalizePath(loc.toFile().toPath()).equals(normalizedExpected);
    }
    URI uri = folder.getLocationURI();
    if (uri != null && "file".equalsIgnoreCase(uri.getScheme())) {
      try {
        return normalizePath(Path.of(uri)).equals(normalizedExpected);
      } catch (Exception ignored) {
        return false;
      }
    }
    return false;
  }

  private static boolean isValidLink(IProject project, String linkName, Path expectedDir) {
    if (STANDARD_OUTPUT_DIR.equals(linkName)) {
      return true;
    }
    IFolder folder = project.getFolder(linkName);
    if (!folder.exists() || !folder.isLinked()) {
      return false;
    }
    return pointsToSamePath(folder, expectedDir);
  }

  private static LinkStatus ensureLinkedFolder(
      IProject project,
      Path projectLocation,
      String linkName,
      Path externalDir,
      IProgressMonitor progress)
      throws CoreException {
    try {
      Files.createDirectories(externalDir.resolve("classes"));
      Files.createDirectories(externalDir.resolve("test-classes"));
    } catch (IOException e) {
      throw new CoreException(
          new Status(
              IStatus.ERROR, BUNDLE_ID, "Failed to create cache directory: " + externalDir, e));
    }

    URI externalUri = externalDir.toUri();
    IFolder folder = project.getFolder(linkName);
    if (folder.exists()) {
      if (!folder.isLinked()) {
        return LinkStatus.CONFLICT;
      }
      if (pointsToSamePath(folder, externalDir)) {
        if (!folder.isDerived()) {
          folder.setDerived(true, progress);
        }
        return LinkStatus.UNCHANGED;
      }
      folder.createLink(externalUri, IResource.REPLACE | IResource.ALLOW_MISSING_LOCAL, progress);
      folder.setDerived(true, progress);
      return LinkStatus.UPDATED;
    }

    if (Files.exists(projectLocation.resolve(linkName))) {
      return LinkStatus.CONFLICT;
    }

    folder.createLink(externalUri, IResource.ALLOW_MISSING_LOCAL, progress);
    folder.setDerived(true, progress);
    return LinkStatus.UPDATED;
  }

  private static boolean removeLinkedFolderIfPresent(
      IProject project, String linkName, IProgressMonitor progress) throws CoreException {
    if (linkName == null || linkName.isBlank() || STANDARD_OUTPUT_DIR.equals(linkName)) {
      return false;
    }
    if (linkName.contains("/") || linkName.contains("\\")) {
      return false;
    }
    IFolder folder = project.getFolder(linkName);
    if (folder.exists() && folder.isLinked()) {
      folder.delete(IResource.FORCE, progress);
      return true;
    }
    return false;
  }

  private static String classifyModule(
      IPath base,
      IPath defaultOutput,
      List<IPath> sourceOutputs,
      String desiredDirectory,
      boolean linkValid) {
    List<IPath> allOutputs = new ArrayList<>();
    if (defaultOutput != null) {
      allOutputs.add(defaultOutput);
    }
    allOutputs.addAll(sourceOutputs);
    if (allOutputs.isEmpty()) {
      return "other";
    }
    int desiredHits = 0;
    int standardHits = 0;
    for (IPath out : allOutputs) {
      if (matchesDirectory(base, out, desiredDirectory)) {
        desiredHits++;
      }
      if (matchesDirectory(base, out, STANDARD_OUTPUT_DIR)) {
        standardHits++;
      }
    }
    if (desiredHits == allOutputs.size()) {
      return linkValid ? "active" : "partial";
    }
    if (standardHits == allOutputs.size()) {
      return "standard";
    }
    if (desiredHits > 0) {
      return "partial";
    }
    return "other";
  }

  private Map<String, Object> executeConfigure(
      String directory, Path cacheRoot, List<Path> roots, IProgressMonitor monitor)
      throws CoreException {
    boolean restoring = STANDARD_OUTPUT_DIR.equals(directory);
    validateDirectoryName(directory, true);
    if (!restoring && cacheRoot == null) {
      throw new IllegalArgumentException(
          "Cache root path is required when enabling linked output.");
    }

    Map<Path, Path> rootPrefixes = computeRootPrefixes(roots);
    IWorkspace workspace = ResourcesPlugin.getWorkspace();
    List<String> updated = new ArrayList<>();
    List<String> conflicts = new ArrayList<>();
    int[] counts = new int[2]; // [0] = total, [1] = active

    workspace.run(
        progress -> {
          List<IProject> projects = findMatchingProjects(workspace, roots);
          counts[0] = projects.size();

          for (IProject project : projects) {
            Path projectLocation = normalizePath(project.getLocation().toFile().toPath());
            String recorded = project.getPersistentProperty(LINK_NAME_KEY);
            Path expectedExternalDir = null;
            boolean linkChanged = false;

            if (!restoring) {
              expectedExternalDir =
                  externalModuleDir(cacheRoot, projectLocation, roots, rootPrefixes);
              LinkStatus linkStatus =
                  ensureLinkedFolder(
                      project, projectLocation, directory, expectedExternalDir, progress);
              if (linkStatus == LinkStatus.CONFLICT) {
                conflicts.add(project.getName());
                continue;
              }
              linkChanged = (linkStatus == LinkStatus.UPDATED);
            }

            IJavaProject java = JavaCore.create(project);
            IPath base = project.getFullPath();
            Set<String> knownDirs = knownDirectories(project, directory);
            IPath current = java.getOutputLocation();
            IPath defaultOutput = outputPath(base, current, knownDirs, directory);
            boolean classpathChanged = !Objects.equals(current, defaultOutput);

            IClasspathEntry[] entries = java.getRawClasspath();
            List<IPath> effectiveSourceOutputs = new ArrayList<>();
            for (int i = 0; i < entries.length; i++) {
              IClasspathEntry entry = entries[i];
              if (entry.getEntryKind() != IClasspathEntry.CPE_SOURCE) {
                continue;
              }
              IPath old = entry.getOutputLocation();
              IPath output = outputPath(base, old, knownDirs, directory);
              if (output != null) {
                effectiveSourceOutputs.add(output);
              }
              if (Objects.equals(old, output)) {
                continue;
              }
              entries[i] =
                  JavaCore.newSourceEntry(
                      entry.getPath(),
                      entry.getInclusionPatterns(),
                      entry.getExclusionPatterns(),
                      output,
                      entry.getExtraAttributes());
              classpathChanged = true;
            }

            if (classpathChanged) {
              java.setRawClasspath(entries, defaultOutput, progress);
            }

            boolean removedOldLink = false;
            if (restoring) {
              removedOldLink |= removeLinkedFolderIfPresent(project, recorded, progress);
              removedOldLink |= removeLinkedFolderIfPresent(project, DEFAULT_LINK_NAME, progress);
              if (recorded != null) {
                project.setPersistentProperty(LINK_NAME_KEY, null);
              }
            } else {
              if (recorded != null && !recorded.equals(directory)) {
                removedOldLink |= removeLinkedFolderIfPresent(project, recorded, progress);
              }
              if (!directory.equals(recorded)) {
                project.setPersistentProperty(LINK_NAME_KEY, directory);
              }
            }

            if (classpathChanged || linkChanged || removedOldLink) {
              updated.add(project.getName());
            }

            boolean linkValid = restoring || isValidLink(project, directory, expectedExternalDir);
            if ("active"
                .equals(
                    classifyModule(
                        base, defaultOutput, effectiveSourceOutputs, directory, linkValid))) {
              counts[1]++;
            }
          }
        },
        workspace.getRoot(),
        IWorkspace.AVOID_UPDATE,
        monitor);

    Map<String, Object> result = new LinkedHashMap<>();
    result.put("directory", directory);
    result.put("cacheRoot", cacheRoot != null ? cacheRoot.toString() : "");
    result.put("total", counts[0]);
    result.put("active", counts[1]);
    result.put("updated", updated);
    result.put("conflicts", conflicts);
    result.put(
        "message",
        updated.isEmpty()
            ? "No Maven output directories needed updating."
            : "Updated modules (" + directory + "): " + String.join(", ", updated));
    return result;
  }

  private Map<String, Object> executeStatus(String linkName, Path cacheRoot, List<Path> roots)
      throws CoreException {
    validateDirectoryName(linkName, false);
    Map<Path, Path> rootPrefixes = computeRootPrefixes(roots);
    IWorkspace workspace = ResourcesPlugin.getWorkspace();
    List<IProject> projects = findMatchingProjects(workspace, roots);

    List<Map<String, Object>> modules = new ArrayList<>();
    int activeCount = 0;
    int standardCount = 0;
    int partialCount = 0;
    int otherCount = 0;

    for (IProject project : projects) {
      IJavaProject java = JavaCore.create(project);
      IPath base = project.getFullPath();
      Path projectLocation = normalizePath(project.getLocation().toFile().toPath());
      IPath defaultOutput = java.getOutputLocation();
      IClasspathEntry[] entries = java.getRawClasspath();

      List<IPath> sourceOutputs = new ArrayList<>();
      Set<String> sourceOutputStrings = new LinkedHashSet<>();
      for (IClasspathEntry entry : entries) {
        if (entry.getEntryKind() != IClasspathEntry.CPE_SOURCE) {
          continue;
        }
        IPath out = entry.getOutputLocation();
        if (out != null) {
          sourceOutputs.add(out);
          sourceOutputStrings.add(relativeToProject(base, out));
        }
      }

      Path expectedExternalDir =
          cacheRoot != null
              ? externalModuleDir(cacheRoot, projectLocation, roots, rootPrefixes)
              : null;
      IFolder linkFolder = project.getFolder(linkName);
      boolean linked = linkFolder.exists() && linkFolder.isLinked();
      boolean linkValid = isValidLink(project, linkName, expectedExternalDir);
      String physicalLocation =
          linked && linkFolder.getLocation() != null ? linkFolder.getLocation().toOSString() : "";

      String state = classifyModule(base, defaultOutput, sourceOutputs, linkName, linkValid);
      switch (state) {
        case "active" -> activeCount++;
        case "standard" -> standardCount++;
        case "partial" -> partialCount++;
        default -> otherCount++;
      }

      Map<String, Object> module = new LinkedHashMap<>();
      module.put("name", project.getName());
      module.put("state", state);
      module.put("linked", linked);
      module.put("defaultOutput", relativeToProject(base, defaultOutput));
      module.put("sourceOutputs", new ArrayList<>(sourceOutputStrings));
      module.put("physicalLocation", physicalLocation);
      modules.add(module);
    }

    Map<String, Object> result = new LinkedHashMap<>();
    result.put("directory", linkName);
    result.put("cacheRoot", cacheRoot != null ? cacheRoot.toString() : "");
    result.put("total", modules.size());
    result.put("active", activeCount);
    result.put("standard", standardCount);
    result.put("partial", partialCount);
    result.put("other", otherCount);
    result.put("modules", modules);
    return result;
  }

  @Override
  public Object executeCommand(String command, List<Object> args, IProgressMonitor monitor)
      throws Exception {
    if (args == null || args.size() < 2 || args.get(0) == null) {
      throw new IllegalArgumentException(
          "Expected arguments: <linkName|target>, <cacheRoot>, <workspaceRoots...>.");
    }
    String directory = args.get(0).toString();
    Path cacheRoot = parseCacheRoot(args.get(1));
    List<Path> roots = parseRoots(args, 2);

    if (CMD_CONFIGURE.equals(command)) {
      return executeConfigure(directory, cacheRoot, roots, monitor);
    }
    if (CMD_STATUS.equals(command)) {
      return executeStatus(directory, cacheRoot, roots);
    }
    throw new UnsupportedOperationException("Unsupported command: " + command);
  }
}
