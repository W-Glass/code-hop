import { describe, expect, it, vi } from 'vitest';
import {
  discoverJavaAdditionalSourceRoots,
  extractModuleDir,
  parseGradleProjectDependencies,
  parseMavenDependencyArtifactIds,
  parseMavenModules,
} from '../src/languages/java/javaModuleDiscovery';

describe('javaModuleDiscovery', () => {
  it('extracts module directories for multi-module source roots and returns null for root single-module repos', () => {
    expect(extractModuleDir('spring-aop/src/main/java')).toEqual({
      moduleDir: 'spring-aop',
      sourceSuffix: 'src/main/java',
    });
    expect(extractModuleDir('services/order-service/src/test/java')).toEqual({
      moduleDir: 'services/order-service',
      sourceSuffix: 'src/test/java',
    });
    expect(extractModuleDir('src/main/java')).toBeNull();
    expect(extractModuleDir('src')).toBeNull();
    expect(extractModuleDir('')).toBeNull();
  });

  it('parses Gradle Groovy and Kotlin DSL project dependencies while ignoring comments', () => {
    const gradleFile = [
      'dependencies {',
      '  // implementation(project(":commented-out"))',
      '  /* api(project(":block-commented")) */',
      '  api(project(":spring-beans"))',
      "  implementation project(':spring-core')",
      '  implementation(project(path = ":modules:shared-utils", configuration = "default"))',
      '  testImplementation(testFixtures(project(":spring-core")))',
      '  optional("org.apache.commons:commons-pool2")',
      '}',
    ].join('\n');

    expect(parseGradleProjectDependencies(gradleFile)).toEqual([
      { modulePath: 'spring-beans', isTestFixtures: false },
      { modulePath: 'spring-core', isTestFixtures: true },
      { modulePath: 'modules/shared-utils', isTestFixtures: false },
    ]);
  });

  it('parses Maven dependency artifactIds and parent modules while ignoring XML comments and placeholders', () => {
    const modulePom = `
      <project>
        <dependencies>
          <!-- <dependency><artifactId>commented-mod</artifactId></dependency> -->
          <dependency>
            <groupId>org.apache.logging.log4j</groupId>
            <artifactId>log4j-api</artifactId>
          </dependency>
          <dependency>
            <groupId>org.junit.jupiter</groupId>
            <artifactId>junit-jupiter</artifactId>
          </dependency>
          <dependency>
            <groupId>org.example</groupId>
            <artifactId>\${dynamic.artifact}</artifactId>
          </dependency>
        </dependencies>
      </project>
    `;

    const rootPom = `
      <project>
        <modules>
          <!-- <module>disabled-mod</module> -->
          <module>log4j-api</module>
          <module>log4j-core</module>
          <module>./sub/nested-mod</module>
        </modules>
      </project>
    `;

    expect(parseMavenDependencyArtifactIds(modulePom)).toEqual(['log4j-api', 'junit-jupiter']);
    expect(parseMavenModules(rootPom)).toEqual(['log4j-api', 'log4j-core', 'sub/nested-mod']);
  });

  it('discovers sibling modules from Spring-style <module>.gradle files', async () => {
    const files: Record<string, string> = {
      'spring-aop/spring-aop.gradle': [
        'dependencies {',
        '  api(project(":spring-beans"))',
        '  api(project(":spring-core"))',
        '  testImplementation(testFixtures(project(":spring-core")))',
        '}',
      ].join('\n'),
    };
    const fetchFile = vi.fn(async (path: string) => files[path] ?? null);

    const mainRoots = await discoverJavaAdditionalSourceRoots('spring-aop/src/main/java', fetchFile);
    expect(mainRoots).toEqual(['spring-beans/src/main/java', 'spring-core/src/main/java']);

    const testRoots = await discoverJavaAdditionalSourceRoots('spring-aop/src/test/java', fetchFile);
    expect(testRoots).toEqual([
      'spring-beans/src/main/java',
      'spring-core/src/main/java',
      'spring-core/src/testFixtures/java',
    ]);
  });

  it('discovers Maven sibling modules by intersecting module pom.xml dependencies with root pom.xml modules', async () => {
    const files: Record<string, string> = {
      'log4j-core/pom.xml': `
        <project>
          <dependencies>
            <dependency>
              <groupId>org.apache.logging.log4j</groupId>
              <artifactId>log4j-api</artifactId>
            </dependency>
            <dependency>
              <groupId>com.fasterxml.jackson.core</groupId>
              <artifactId>jackson-databind</artifactId>
            </dependency>
          </dependencies>
        </project>
      `,
      'pom.xml': `
        <project>
          <modules>
            <module>log4j-api</module>
            <module>log4j-core</module>
            <module>log4j-1.2-api</module>
          </modules>
        </project>
      `,
    };
    const fetchFile = vi.fn(async (path: string) => files[path] ?? null);

    const roots = await discoverJavaAdditionalSourceRoots('log4j-core/src/main/java', fetchFile);
    expect(roots).toEqual(['log4j-api/src/main/java']);
  });

  it('performs zero fetches for single-module repositories at the repo root', async () => {
    const fetchFile = vi.fn(async () => null);
    const roots = await discoverJavaAdditionalSourceRoots('src/main/java', fetchFile);
    expect(roots).toEqual([]);
    expect(fetchFile).not.toHaveBeenCalled();
  });
});
