import { describe, expect, it, vi } from 'vitest';
import { IndexManager } from '../src/core/indexManager';
import { SourceLocation } from '../src/core/types';
import { javaAnalyzer } from '../src/languages/java/javaAnalyzer';
import { githubAdapter } from '../src/platforms/github/githubAdapter';

const REPO_FILES: Record<string, string> = {
  'src/main/java/com/acme/shop/OrderController.java': [
    'package com.acme.shop;',
    '',
    'import java.util.List;',
    'import com.acme.shop.service.OrderService;',
    'import static com.acme.shop.util.IdGenerator.nextId;',
    'import com.acme.shop.model.*;',
    '',
    'public class OrderController {',
    '  private final OrderService orderService;',
    '',
    '  public OrderController(OrderService orderService) {',
    '    this.orderService = orderService;',
    '  }',
    '',
    '  public Order create(String customerId) {',
    '    String id = nextId();',
    '    Order draft = new Order(id, customerId);',
    '    Order saved = orderService.submitOrder(draft);',
    '    logCreation(saved);',
    '    return saved;',
    '  }',
    '',
    '  private void logCreation(Order order) {',
    '    SamePackageHelper.audit(order);',
    '  }',
    '}',
  ].join('\n'),

  'src/main/java/com/acme/shop/service/OrderService.java': [
    'package com.acme.shop.service;',
    '',
    'import com.acme.shop.model.Order;',
    'import com.acme.shop.repo.OrderRepository;',
    '',
    'public class OrderService {',
    '  public OrderService() {',
    '  }',
    '',
    '  public Order submitOrder(Order order) {',
    '    return order;',
    '  }',
    '}',
  ].join('\n'),

  'src/main/java/com/acme/shop/util/IdGenerator.java': [
    'package com.acme.shop.util;',
    '',
    'public final class IdGenerator {',
    '  private IdGenerator() {}',
    '',
    '  public static String nextId() {',
    '    return "id-1";',
    '  }',
    '}',
  ].join('\n'),

  'src/main/java/com/acme/shop/model/Order.java': [
    'package com.acme.shop.model;',
    '',
    'public class Order {',
    '  private final String id;',
    '  private final String customerId;',
    '',
    '  public Order(String id, String customerId) {',
    '    this.id = id;',
    '    this.customerId = customerId;',
    '  }',
    '}',
  ].join('\n'),

  'src/main/java/com/acme/shop/SamePackageHelper.java': [
    'package com.acme.shop;',
    '',
    'import com.acme.shop.model.Order;',
    '',
    'public class SamePackageHelper {',
    '  public static void audit(Order order) {',
    '  }',
    '}',
  ].join('\n'),

  'src/main/java/com/acme/shop/repo/OrderRepository.java': [
    'package com.acme.shop.repo;',
    'public interface OrderRepository {}',
  ].join('\n'),
};

describe('IndexManager', () => {
  const baseLoc: SourceLocation = {
    host: 'github',
    owner: 'acme',
    repo: 'shop',
    ref: 'main',
    filePath: 'src/main/java/com/acme/shop/OrderController.java',
  };

  it('indexes only direct non-JDK imports and does not crawl transitive imports', async () => {
    const fetchedPaths: string[] = [];
    const fetcher = vi.fn(async (loc: SourceLocation) => {
      fetchedPaths.push(loc.filePath);
      return REPO_FILES[loc.filePath] ?? null;
    });

    const manager = new IndexManager([javaAnalyzer], [githubAdapter], fetcher);
    await manager.indexCurrentFile(
      baseLoc,
      REPO_FILES['src/main/java/com/acme/shop/OrderController.java'],
    );

    // Should prefetch OrderService.java and IdGenerator.java
    expect(fetchedPaths).toContain('src/main/java/com/acme/shop/service/OrderService.java');
    expect(fetchedPaths).toContain('src/main/java/com/acme/shop/util/IdGenerator.java');

    // Should NOT fetch java.util.List or transitive import OrderRepository.java
    expect(fetchedPaths.some((p) => p.includes('List'))).toBe(false);
    expect(fetchedPaths).not.toContain('src/main/java/com/acme/shop/repo/OrderRepository.java');
  });

  it('resolves import lines, types, qualified method calls, static imports, and same-file symbols', async () => {
    const fetcher = vi.fn(async (loc: SourceLocation) => REPO_FILES[loc.filePath] ?? null);
    const manager = new IndexManager([javaAnalyzer], [githubAdapter], fetcher);
    const content = REPO_FILES['src/main/java/com/acme/shop/OrderController.java'];
    const lines = content.split('\n');
    await manager.indexCurrentFile(baseLoc, content);

    // 1. Ctrl+Click on `import com.acme.shop.service.OrderService;` (line 4)
    const importLineCtx = javaAnalyzer.extractTokenContext(
      lines[3],
      lines[3].indexOf('OrderService'),
      4,
    )!;
    const importTarget = await manager.resolveTokenNavigation(importLineCtx);
    expect(importTarget).toMatchObject({
      symbolName: 'OrderService',
      symbolKind: 'class',
      isSameFile: false,
      url: 'https://github.com/acme/shop/blob/main/src/main/java/com/acme/shop/service/OrderService.java#L6',
    });

    // 2. Ctrl+Click on `nextId()` call from `import static` (line 16)
    const staticCallCtx = javaAnalyzer.extractTokenContext(
      lines[15],
      lines[15].indexOf('nextId'),
      16,
    )!;
    const staticTarget = await manager.resolveTokenNavigation(staticCallCtx);
    expect(staticTarget).toMatchObject({
      symbolName: 'nextId',
      symbolKind: 'method',
      isSameFile: false,
      url: 'https://github.com/acme/shop/blob/main/src/main/java/com/acme/shop/util/IdGenerator.java#L6',
    });

    // 3. Ctrl+Click on `new Order(id, customerId)` from wildcard import `com.acme.shop.model.*` (line 17)
    const ctorCtx = javaAnalyzer.extractTokenContext(
      lines[16],
      lines[16].indexOf('new Order') + 4,
      17,
    )!;
    const ctorTarget = await manager.resolveTokenNavigation(ctorCtx);
    expect(ctorTarget).toMatchObject({
      symbolName: 'Order',
      symbolKind: 'constructor',
      isSameFile: false,
      url: 'https://github.com/acme/shop/blob/main/src/main/java/com/acme/shop/model/Order.java#L7',
    });

    // 4. Ctrl+Click on `orderService.submitOrder(draft)` (line 18) -> jumps to submitOrder in OrderService.java#L10
    const methodCtx = javaAnalyzer.extractTokenContext(
      lines[17],
      lines[17].indexOf('submitOrder'),
      18,
    )!;
    const methodTarget = await manager.resolveTokenNavigation(methodCtx);
    expect(methodTarget).toMatchObject({
      symbolName: 'submitOrder',
      symbolKind: 'method',
      isSameFile: false,
      url: 'https://github.com/acme/shop/blob/main/src/main/java/com/acme/shop/service/OrderService.java#L10',
    });

    // 5. Ctrl+Click on `logCreation(saved)` (line 19) -> jumps to line 23 in same file
    const sameFileMethodCtx = javaAnalyzer.extractTokenContext(
      lines[18],
      lines[18].indexOf('logCreation'),
      19,
    )!;
    const sameFileTarget = await manager.resolveTokenNavigation(sameFileMethodCtx);
    expect(sameFileTarget).toMatchObject({
      symbolName: 'logCreation',
      symbolKind: 'method',
      isSameFile: true,
      url: 'https://github.com/acme/shop/blob/main/src/main/java/com/acme/shop/OrderController.java#L23',
    });

    // 6. Ctrl+Click on `SamePackageHelper.audit(order)` (line 24) -> resolves same-package class and method
    const samePkgMethodCtx = javaAnalyzer.extractTokenContext(
      lines[23],
      lines[23].indexOf('audit'),
      24,
    )!;
    const samePkgTarget = await manager.resolveTokenNavigation(samePkgMethodCtx);
    expect(samePkgTarget).toMatchObject({
      symbolName: 'audit',
      symbolKind: 'method',
      isSameFile: false,
      url: 'https://github.com/acme/shop/blob/main/src/main/java/com/acme/shop/SamePackageHelper.java#L6',
    });
  });

  it('resolves constructor this(...) calls, overloaded methods, cast receivers, and nested enum constants', async () => {
    const filterFiles: Record<string, string> = {
      'log4j-core/src/main/java/org/apache/logging/log4j/core/filter/AbstractFilterable.java': [
        'package org.apache.logging.log4j.core.filter;',
        'import org.apache.logging.log4j.core.Filter;',
        'import org.apache.logging.log4j.core.config.Property;',
        'public abstract class AbstractFilterable {',
        '  private Filter filter;',
        '  protected AbstractFilterable() {',
        '    this(null, Property.EMPTY_ARRAY);',
        '  }',
        '  protected AbstractFilterable(final Filter filter, final Property[] propertyArray) {',
        '    this.filter = filter;',
        '  }',
        '  public void addFilter(final Filter filter) {',
        '    this.filter = ((CompositeFilter) this.filter).addFilter(filter);',
        '  }',
        '  public boolean isFiltered() {',
        '    return filter.filter("ev") == Filter.Result.DENY;',
        '  }',
        '  public boolean stop(final long timeout, final String unit) {',
        '    return stop(timeout, unit, true);',
        '  }',
        '  protected boolean stop(final long timeout, final String unit, final boolean changeState) {',
        '    return true;',
        '  }',
        '}',
      ].join('\n'),
      'log4j-core/src/main/java/org/apache/logging/log4j/core/Filter.java': [
        'package org.apache.logging.log4j.core;',
        'public interface Filter {',
        '  Filter[] EMPTY_ARRAY = {};',
        '  enum Result {',
        '    ACCEPT,',
        '    DENY;',
        '  }',
        '  Result filter(String a, String b);',
        '  Result filter(String event);',
        '}',
      ].join('\n'),
      'log4j-core/src/main/java/org/apache/logging/log4j/core/config/Property.java': [
        'package org.apache.logging.log4j.core.config;',
        'public final class Property {',
        '  public static final Property[] EMPTY_ARRAY = {};',
        '}',
      ].join('\n'),
      'log4j-core/src/main/java/org/apache/logging/log4j/core/filter/CompositeFilter.java': [
        'package org.apache.logging.log4j.core.filter;',
        'import org.apache.logging.log4j.core.Filter;',
        'public final class CompositeFilter {',
        '  public CompositeFilter addFilter(final Filter filter) {',
        '    return this;',
        '  }',
        '}',
      ].join('\n'),
    };

    const loc: SourceLocation = {
      host: 'github',
      owner: 'apache',
      repo: 'logging-log4j2',
      ref: '2.x',
      filePath:
        'log4j-core/src/main/java/org/apache/logging/log4j/core/filter/AbstractFilterable.java',
    };

    const manager = new IndexManager(
      [javaAnalyzer],
      [githubAdapter],
      async (l) => filterFiles[l.filePath] ?? null,
    );
    const content = filterFiles[loc.filePath];
    const lines = content.split('\n');
    await manager.indexCurrentFile(loc, content);

    // 1. `this(null, Property.EMPTY_ARRAY)` on line 7 -> jumps to 2-arg constructor on line 9
    const thisCtorCtx = javaAnalyzer.extractTokenContext(lines[6], lines[6].indexOf('this'), 7)!;
    const thisCtorTarget = await manager.resolveTokenNavigation(thisCtorCtx);
    expect(thisCtorTarget).toMatchObject({
      symbolName: 'AbstractFilterable',
      symbolKind: 'constructor',
      isSameFile: true,
      url: 'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/filter/AbstractFilterable.java#L9',
    });

    // 2. `Property.EMPTY_ARRAY` on line 7 -> jumps to EMPTY_ARRAY field on line 3 of Property.java
    const emptyArrCtx = javaAnalyzer.extractTokenContext(
      lines[6],
      lines[6].indexOf('EMPTY_ARRAY'),
      7,
    )!;
    const emptyArrTarget = await manager.resolveTokenNavigation(emptyArrCtx);
    expect(emptyArrTarget).toMatchObject({
      symbolName: 'EMPTY_ARRAY',
      symbolKind: 'field',
      isSameFile: false,
      url: 'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/config/Property.java#L3',
    });

    // 3. `((CompositeFilter) this.filter).addFilter(filter)` on line 13 -> jumps to CompositeFilter.addFilter on line 4
    const castCallCtx = javaAnalyzer.extractTokenContext(
      lines[12],
      lines[12].indexOf('addFilter'),
      13,
    )!;
    const castCallTarget = await manager.resolveTokenNavigation(castCallCtx);
    expect(castCallTarget).toMatchObject({
      symbolName: 'addFilter',
      symbolKind: 'method',
      isSameFile: false,
      url: 'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/filter/CompositeFilter.java#L4',
    });

    // 4. `filter.filter("ev")` on line 16 -> jumps to 1-arg `filter(String event)` on line 9 of Filter.java
    const overloadedFilterCtx = javaAnalyzer.extractTokenContext(
      lines[15],
      lines[15].indexOf('.filter(') + 1,
      16,
    )!;
    const overloadedFilterTarget = await manager.resolveTokenNavigation(overloadedFilterCtx);
    expect(overloadedFilterTarget).toMatchObject({
      symbolName: 'filter',
      symbolKind: 'method',
      isSameFile: false,
      url: 'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/Filter.java#L9',
    });

    // 5. `Filter.Result.DENY` on line 16 -> jumps to DENY on line 6 of Filter.java
    const denyCtx = javaAnalyzer.extractTokenContext(lines[15], lines[15].indexOf('DENY'), 16)!;
    const denyTarget = await manager.resolveTokenNavigation(denyCtx);
    expect(denyTarget).toMatchObject({
      symbolName: 'DENY',
      symbolKind: 'field',
      isSameFile: false,
      url: 'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/Filter.java#L6',
    });

    // 6. `return stop(timeout, unit, true)` on line 19 -> jumps to 3-arg overload on line 21
    const stopCtx = javaAnalyzer.extractTokenContext(lines[18], lines[18].indexOf('stop'), 19)!;
    const stopTarget = await manager.resolveTokenNavigation(stopCtx);
    expect(stopTarget).toMatchObject({
      symbolName: 'stop',
      symbolKind: 'method',
      isSameFile: true,
      url: 'https://github.com/apache/logging-log4j2/blob/2.x/log4j-core/src/main/java/org/apache/logging/log4j/core/filter/AbstractFilterable.java#L21',
    });
  });
});
