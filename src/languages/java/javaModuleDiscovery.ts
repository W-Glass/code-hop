const SOURCE_ROOT_SUFFIXES = [
  'src/main/java',
  'src/test/java',
  'src/it/java',
  'src/testFixtures/java',
  'src/main/kotlin',
  'src/test/kotlin',
  'src/commonMain/kotlin',
  'src/commonTest/kotlin',
  'src/jvmMain/kotlin',
  'src/jvmTest/kotlin',
  'src/kotlin',
  'src/java',
  'src',
];

export interface ModuleDirInfo {
  moduleDir: string;
  sourceSuffix: string;
}

export interface GradleProjectDependency {
  modulePath: string;
  isTestFixtures: boolean;
}

function normalizePath(path: string): string {
  return path.replace(/^\/+|\/+$/g, '');
}

function joinPath(base: string, rel: string): string {
  const cleanBase = normalizePath(base);
  const cleanRel = normalizePath(rel).replace(/^\.\//, '');
  if (!cleanBase) return cleanRel;
  if (!cleanRel) return cleanBase;
  return `${cleanBase}/${cleanRel}`;
}

function leafName(path: string): string {
  const clean = normalizePath(path);
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? clean : clean.slice(idx + 1);
}

/**
 * Extracts the module directory from a Java source root path.
 * Returns null for single-module repositories where the source root is at the repo root (e.g. `src/main/java`).
 */
export function extractModuleDir(sourceRoot: string): ModuleDirInfo | null {
  const clean = normalizePath(sourceRoot);
  if (!clean) {
    return null;
  }

  for (const suffix of SOURCE_ROOT_SUFFIXES) {
    if (clean === suffix) {
      return null;
    }
    if (clean.endsWith(`/${suffix}`)) {
      const moduleDir = clean.slice(0, clean.length - suffix.length - 1);
      if (moduleDir) {
        return { moduleDir, sourceSuffix: suffix };
      }
      return null;
    }
  }

  return null;
}

function stripGradleComments(content: string): string {
  return content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/**
 * Extracts in-repo Gradle `project(":...")` dependencies from a `.gradle` or `.gradle.kts` file.
 */
export function parseGradleProjectDependencies(content: string): GradleProjectDependency[] {
  const cleaned = stripGradleComments(content);
  const results = new Map<string, GradleProjectDependency>();

  const pattern =
    /(testFixtures\s*\(\s*)?\bproject\s*\(\s*(?:path\s*[:=]\s*)?['"](:?[A-Za-z0-9_.:-]+)['"]/g;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(cleaned)) !== null) {
    const isTestFixtures = Boolean(match[1]);
    const rawProjectPath = match[2];
    const modulePath = rawProjectPath
      .replace(/^:+/, '')
      .replace(/:+/g, '/')
      .replace(/^\/+|\/+$/g, '');

    if (!modulePath) {
      continue;
    }

    const existing = results.get(modulePath);
    if (existing) {
      if (isTestFixtures) {
        existing.isTestFixtures = true;
      }
    } else {
      results.set(modulePath, { modulePath, isTestFixtures });
    }
  }

  return Array.from(results.values());
}

function stripXmlComments(content: string): string {
  return content.replace(/<!--[\s\S]*?-->/g, '');
}

/**
 * Extracts `<artifactId>` values from `<dependency>` blocks in a Maven `pom.xml`.
 */
export function parseMavenDependencyArtifactIds(pomContent: string): string[] {
  const cleaned = stripXmlComments(pomContent);
  const artifactIds: string[] = [];
  const seen = new Set<string>();

  const depRegex = /<dependency\b[^>]*>([\s\S]*?)<\/dependency>/g;
  let depMatch: RegExpExecArray | null;
  while ((depMatch = depRegex.exec(cleaned)) !== null) {
    const body = depMatch[1];
    const artifactMatch = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(body);
    if (!artifactMatch) {
      continue;
    }
    const artifactId = artifactMatch[1].trim();
    if (!artifactId || artifactId.includes('${') || seen.has(artifactId)) {
      continue;
    }
    seen.add(artifactId);
    artifactIds.push(artifactId);
  }

  return artifactIds;
}

/**
 * Extracts `<module>` paths from a parent/root Maven `pom.xml`.
 */
export function parseMavenModules(pomContent: string): string[] {
  const cleaned = stripXmlComments(pomContent);
  const modules: string[] = [];
  const seen = new Set<string>();

  const modRegex = /<module>\s*([^<]+?)\s*<\/module>/g;
  let match: RegExpExecArray | null;
  while ((match = modRegex.exec(cleaned)) !== null) {
    const modPath = normalizePath(match[1].trim()).replace(/^\.\//, '');
    if (!modPath || modPath.includes('${') || seen.has(modPath)) {
      continue;
    }
    seen.add(modPath);
    modules.push(modPath);
  }

  return modules;
}

/**
 * Discovers sibling Java module source roots (e.g. `spring-core/src/main/java`,
 * `log4j-api/src/main/java`) by reading the current module's Gradle or Maven build file.
 */
export async function discoverJavaAdditionalSourceRoots(
  sourceRoot: string,
  fetchFile: (repoFilePath: string) => Promise<string | null>,
  targetSourceSuffixes: string[] = ['src/main/java'],
): Promise<string[]> {
  const info = extractModuleDir(sourceRoot);
  if (!info) {
    return [];
  }

  const { moduleDir, sourceSuffix } = info;
  const modLeaf = leafName(moduleDir);
  const isTestContext = sourceSuffix.includes('test');

  const [buildGradle, buildGradleKts, namedGradle, pomXml] = await Promise.all([
    fetchFile(`${moduleDir}/build.gradle`),
    fetchFile(`${moduleDir}/build.gradle.kts`),
    fetchFile(`${moduleDir}/${modLeaf}.gradle`),
    fetchFile(`${moduleDir}/pom.xml`),
  ]);

  let gradleContent = buildGradle ?? buildGradleKts ?? namedGradle;
  if (gradleContent === null && pomXml === null) {
    gradleContent = await fetchFile(`${moduleDir}/${modLeaf}.gradle.kts`);
  }

  // 1. Gradle module build file
  if (gradleContent !== null) {
    const deps = parseGradleProjectDependencies(gradleContent);
    const roots: string[] = [];
    const seen = new Set<string>();

    const addRoot = (root: string) => {
      if (!seen.has(root)) {
        seen.add(root);
        roots.push(root);
      }
    };

    for (const dep of deps) {
      if (dep.modulePath !== moduleDir) {
        for (const suffix of targetSourceSuffixes) {
          addRoot(`${dep.modulePath}/${suffix}`);
        }
      }
      if (dep.isTestFixtures && isTestContext) {
        addRoot(`${dep.modulePath}/src/testFixtures/java`);
      }
    }

    return roots;
  }

  // 2. Maven module pom.xml
  if (pomXml !== null) {
    const depArtifacts = parseMavenDependencyArtifactIds(pomXml);
    if (depArtifacts.length === 0) {
      return [];
    }

    // Collect candidate parent/root pom.xml paths
    const parentPomDirs: string[] = [];
    const lastSlash = moduleDir.lastIndexOf('/');
    if (lastSlash !== -1) {
      parentPomDirs.push(moduleDir.slice(0, lastSlash));
    }
    parentPomDirs.push('');

    const uniqueParentDirs = Array.from(new Set(parentPomDirs));
    const parentPoms = await Promise.all(
      uniqueParentDirs.map(async (dir) => ({
        dir,
        content: await fetchFile(dir ? `${dir}/pom.xml` : 'pom.xml'),
      })),
    );

    // Map artifact/leaf name -> repo-relative module directory
    const modulePathByName = new Map<string, string>();
    for (const { dir, content } of parentPoms) {
      if (!content) continue;
      for (const mod of parseMavenModules(content)) {
        const resolvedModDir = joinPath(dir, mod);
        const modLeafName = leafName(resolvedModDir);
        if (!modulePathByName.has(modLeafName)) {
          modulePathByName.set(modLeafName, resolvedModDir);
        }
        if (!modulePathByName.has(resolvedModDir)) {
          modulePathByName.set(resolvedModDir, resolvedModDir);
        }
      }
    }

    const roots: string[] = [];
    const seen = new Set<string>();
    for (const artifactId of depArtifacts) {
      const targetModDir = modulePathByName.get(artifactId);
      if (targetModDir && targetModDir !== moduleDir) {
        for (const suffix of targetSourceSuffixes) {
          const root = `${targetModDir}/${suffix}`;
          if (!seen.has(root)) {
            seen.add(root);
            roots.push(root);
          }
        }
      }
    }

    return roots;
  }

  return [];
}
