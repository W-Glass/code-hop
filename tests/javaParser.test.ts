import { describe, expect, it } from 'vitest';
import { javaAnalyzer } from '../src/languages/java/javaAnalyzer';
import { parseJavaFile, sanitizeJavaSource } from '../src/languages/java/javaParser';

describe('JavaParser & JavaAnalyzer', () => {
  it('preserves exact line numbers when sanitizing comments and string literals', () => {
    const source = [
      'package com.example.demo;',
      '/*',
      ' * Multi-line comment with class FakeClass {} and import fake.Pkg;',
      ' */',
      'import com.example.service.UserService; // trailing comment with { }',
      'public class DemoApp {',
      '  private String template = "class NotAClass { void nope() {} }";',
      '  public void run() {',
      '  }',
      '}',
    ].join('\n');

    const sanitized = sanitizeJavaSource(source);
    expect(sanitized.split('\n').length).toBe(source.split('\n').length);

    const parsed = parseJavaFile(source, 'src/main/java/com/example/demo/DemoApp.java');
    expect(parsed.packageName).toBe('com.example.demo');
    expect(parsed.imports).toHaveLength(1);
    expect(parsed.imports[0]).toMatchObject({
      packageName: 'com.example.service',
      typeName: 'UserService',
      isStatic: false,
      isWildcard: false,
      line: 5,
    });

    const classSymbols = parsed.symbols.filter((s) => s.kind === 'class');
    expect(classSymbols).toHaveLength(1);
    expect(classSymbols[0]).toMatchObject({
      name: 'DemoApp',
      kind: 'class',
      line: 6,
      endLine: 10,
    });

    const methodSym = parsed.symbols.find((s) => s.kind === 'method' && s.name === 'run');
    expect(methodSym).toMatchObject({
      name: 'run',
      parentType: 'DemoApp',
      line: 8,
      endLine: 9,
    });
  });

  it('parses classes, interfaces, enums, records, constructors, fields, and local variables', () => {
    const source = [
      'package com.acme.order;',
      '',
      'import com.acme.user.User;',
      'import static com.acme.util.Preconditions.checkNotNull;',
      'import com.acme.model.*;',
      '',
      'public class OrderProcessor extends BaseProcessor implements Runnable {',
      '  private final OrderRepository repository;',
      '  private static final int MAX_RETRIES = 3;',
      '',
      '  public OrderProcessor(OrderRepository repository) {',
      '    this.repository = checkNotNull(repository);',
      '  }',
      '',
      '  @Override',
      '  public void run() {',
      '    OrderDraft draft = new OrderDraft();',
      '    var validator = new OrderValidator();',
      '    for (OrderItem item : draft.getItems()) {',
      '      validator.validate(item);',
      '    }',
      '  }',
      '',
      '  public enum Status {',
      '    PENDING,',
      '    APPROVED,',
      '    REJECTED;',
      '  }',
      '',
      '  public record AuditEntry(String actor, long timestamp) {',
      '  }',
      '}',
    ].join('\n');

    const parsed = parseJavaFile(source, 'src/main/java/com/acme/order/OrderProcessor.java');
    expect(parsed.packageName).toBe('com.acme.order');
    expect(parsed.imports).toHaveLength(3);
    expect(parsed.imports[1]).toMatchObject({
      packageName: 'com.acme.util',
      typeName: 'Preconditions',
      memberName: 'checkNotNull',
      isStatic: true,
      isWildcard: false,
      line: 4,
    });

    const processorClass = parsed.symbols.find((s) => s.name === 'OrderProcessor' && s.kind === 'class');
    expect(processorClass).toBeDefined();
    expect(processorClass?.line).toBe(7);
    expect(processorClass?.superTypes).toEqual(['BaseProcessor', 'Runnable']);

    const repoField = parsed.symbols.find((s) => s.name === 'repository' && s.kind === 'field');
    expect(repoField).toMatchObject({
      name: 'repository',
      kind: 'field',
      typeName: 'OrderRepository',
      parentType: 'OrderProcessor',
      line: 8,
    });

    const ctor = parsed.symbols.find((s) => s.kind === 'constructor' && s.name === 'OrderProcessor');
    expect(ctor?.line).toBe(11);

    const enumConstant = parsed.symbols.find((s) => s.name === 'APPROVED' && s.parentType === 'Status');
    expect(enumConstant).toMatchObject({
      name: 'APPROVED',
      kind: 'field',
      parentType: 'Status',
      line: 26,
    });

    const recordSym = parsed.symbols.find((s) => s.name === 'AuditEntry' && s.kind === 'record');
    expect(recordSym?.line).toBe(30);

    const draftVar = parsed.variables.find((v) => v.name === 'draft');
    expect(draftVar).toMatchObject({
      name: 'draft',
      typeName: 'OrderDraft',
      line: 17,
    });

    const validatorVar = parsed.variables.find((v) => v.name === 'validator');
    expect(validatorVar).toMatchObject({
      name: 'validator',
      typeName: 'OrderValidator',
      line: 18,
    });

    const itemVar = parsed.variables.find((v) => v.name === 'item');
    expect(itemVar).toMatchObject({
      name: 'item',
      typeName: 'OrderItem',
      line: 19,
    });
  });

  it('infers source root from package declaration and resolves candidate paths', () => {
    const root = javaAnalyzer.inferSourceRoot(
      'module-a/src/main/java/com/acme/order/OrderProcessor.java',
      'com.acme.order',
    );
    expect(root).toBe('module-a/src/main/java');

    const candidates = javaAnalyzer.resolveImportCandidatePaths(
      {
        raw: 'import com.acme.user.UserService;',
        importedPath: 'com.acme.user.UserService',
        packageName: 'com.acme.user',
        typeName: 'UserService',
        isStatic: false,
        isWildcard: false,
        line: 3,
      },
      root,
    );
    expect(candidates).toEqual(['module-a/src/main/java/com/acme/user/UserService.java']);
  });
});
