/**
 * OpenAPI 适配器
 * 基于 openapi-typescript AST 进行二次处理
 * 将 OpenAPI 文档转换为标准输出格式 (StandardOutput)
 *
 * 设计说明：
 * 该适配器为无状态门面（stateless façade），所有 per-parse 状态都封装在
 * `ParseContext` 中，确保可重入、可并发调用。
 */

import openapiTS from 'openapi-typescript';
import ts from 'typescript';
import { load as loadYaml } from 'js-yaml';
import {
  createAdapterLogger,
  sanitizeOptions,
} from '@api-codegen-universal/core';
import type {
  IAdapter,
  StandardOutput,
  SchemaDefinition,
  ApiDefinition,
  Metadata,
  NamingStyle,
  AdapterLogger,
  WarningsCollector,
} from '@api-codegen-universal/core';
import type {
  InputSource,
  OpenAPIOptions,
  OpenAPIDocument,
  ApifoxGenericMeta,
} from '../types';
import { extractStringFromNode, decodeSchemaName } from './ast-utils';
import { PathClassifier, GenericDetector } from '../utils';
import { resolveComponentSchemaNames } from '../utils/schema-name-utils';
import {
  applyTypeNamePrefix,
  hasTypeNamePrefix,
} from '../utils/type-name-prefix';
import { SchemaExtractor } from './schema-extractor';
import { InterfaceGenerator } from './interface-generator';
import { ParameterExtractor } from './parameter-extractor';
import { RequestResponseExtractor } from './request-response-extractor';
import { ApiExtractor } from './api-extractor';

// ===================================================================================
// Per-parse 上下文（所有 per-parse 状态的容器）
// ===================================================================================

interface ParseContext {
  // ---- 配置（不可变） ----
  namingStyle: NamingStyle;
  interfaceExportMode: 'export' | 'declare';
  /** 类型声明名统一前缀（undefined = 不添加） */
  typeNamePrefix: string | undefined;
  shouldGenerateSchemas: boolean;
  shouldGenerateInterfaces: boolean;
  shouldGenerateApis: boolean;
  pathClassification: {
    outputPrefix: string;
    commonPrefix: string;
    maxDepth: number;
  };

  // ---- 共享可变状态 ----
  genericBaseTypes: Map<string, string>;
  genericInfoMap: Map<string, ApifoxGenericMeta>;

  // ---- 输出累加器 ----
  schemas: Record<string, SchemaDefinition>;
  interfaces: Record<string, string>;
  apis: ApiDefinition[];

  // ---- 日志 ----
  logger: AdapterLogger;

  /** 可选的 warnings 收集器（由调用方透传，如 ApifoxAdapter），用于汇总自动修复 */
  warnings?: WarningsCollector;
}

// ===================================================================================
// 关键 AST 节点集合
// ===================================================================================

interface KeyASTNodes {
  pathsNode?: ts.InterfaceDeclaration;
  operationsNode?: ts.InterfaceDeclaration;
  componentsNode?: ts.InterfaceDeclaration;
}

// ===================================================================================
// 提取器集合
// ===================================================================================

interface Extractors {
  schemaExtractor: SchemaExtractor;
  interfaceGenerator: InterfaceGenerator;
  parameterExtractor: ParameterExtractor;
  requestResponseExtractor: RequestResponseExtractor;
  apiExtractor: ApiExtractor;
}

// ===================================================================================
// 默认 fetch 超时时间（毫秒）
// ===================================================================================

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

// ===================================================================================
// OpenAPI 适配器
// ===================================================================================

/**
 * OpenAPI 适配器
 *
 * 该适配器负责将 OpenAPI 文档转换为标准输出格式。
 * 它使用 openapi-typescript 将 OpenAPI 转换为 TypeScript AST，
 * 然后遍历 AST 提取 Schema、Interface 和 API 定义。
 *
 * 处理流程:
 * 1. 加载原始文档（仅一次）
 * 2. 调用 openapi-typescript 获取 TypeScript AST（复用已加载文档，避免二次抓取）
 * 3. 遍历 AST 提取类型信息
 * 4. 转换为标准格式
 */
export class OpenAPIAdapter implements IAdapter<OpenAPIOptions, InputSource> {
  /**
   * 解析 OpenAPI 文档
   *
   * @param source 输入源 (URL, 文件路径, 或对象)
   * @param options 配置选项
   * @returns 标准输出格式
   */
  async parse(
    source: InputSource,
    options?: OpenAPIOptions,
  ): Promise<StandardOutput> {
    // 1. 构建 logger
    const sourceLabel = describeSource(source);
    const logger = createAdapterLogger(options, {
      adapter: 'openapi',
      source: sourceLabel,
    });

    // 2. 先加载原始文档（仅一次，后续传给 openapiTS 避免二次抓取）
    const rawDocument = await loadRawDocument(
      source,
      logger,
      options?.fetchTimeoutMs,
    );

    // 3. 使用 openapi-typescript 生成 TypeScript AST
    //    如果成功加载了原始文档，直接传入对象（避免二次 fetch/parse）
    //    否则回退到原始 source（让 openapiTS 自行处理）
    const astSource: InputSource | OpenAPIDocument = rawDocument ?? source;
    const ast = await openapiTS(astSource as InputSource, {
      transform: options?.transform,
    });

    // 4. 构建 per-parse 上下文
    const ctx = buildParseContext(options, logger);

    // 5. 预处理泛型信息（从 x-apifox-generic 元数据中提取）
    preprocessGenericInfo(rawDocument, ctx);

    // 6. 查找关键 AST 节点（schema 名称消歧依赖 components 节点，须先执行）
    const nodes = findKeyNodes(ast);

    // 7. 预计算组件 schema 名称映射（归一化冲突消歧），
    //    由 schema 提取 / interface 生成 / 响应引用解析三处共享。
    //    组件 schema 的 typeNamePrefix 在此注入：映射键使用加前缀后的原始名。
    //    （参数接口/内联 schema 等自动生成名在各自生成点加前缀。）
    const schemaNameMap =
      nodes.componentsNode &&
      (ctx.shouldGenerateSchemas || !!ctx.typeNamePrefix)
        ? collectComponentSchemaNames(
            nodes.componentsNode,
            ctx.namingStyle,
            ctx.typeNamePrefix,
            ctx.warnings,
          )
        : undefined;

    // 8. 构建提取器（每次 parse 独立实例，无共享状态）
    const extractors = buildExtractors(ctx, schemaNameMap);

    // 9. 执行提取
    runExtraction(nodes, extractors, ctx);

    // 10. 从原始文档补全 tags（openapi-typescript 的 AST 不含 tags 信息）
    enrichTagsFromRawDocument(ctx.apis, rawDocument);

    // 11. 返回标准格式
    return {
      schemas: ctx.schemas,
      interfaces: ctx.interfaces,
      apis: ctx.apis,
      metadata: buildMetadata(source, options, rawDocument),
    };
  }

  /**
   * 验证输入源
   * 检查是否为有效的 OpenAPI 文档
   *
   * 对 URL / 文件路径输入会先经 loadDocument 加载（fetch 受
   * fetchTimeoutMs 约束，默认 30s），避免验证阶段无超时等待。
   * Stream 输入无法二次读取，仍直接交给 openapiTS 消费。
   *
   * @param source 输入源
   * @param options 可选配置（fetchTimeoutMs / transform）
   * @returns 是否有效
   */
  async validate(
    source: InputSource,
    options?: OpenAPIOptions,
  ): Promise<boolean> {
    try {
      const isStream =
        typeof source === 'object' &&
        source !== null &&
        ('read' in source || 'getReader' in source);

      if (isStream) {
        await openapiTS(source);
        return true;
      }

      const doc = await loadDocument(source, options?.fetchTimeoutMs);
      await openapiTS(doc as InputSource, { transform: options?.transform });
      return true;
    } catch {
      return false;
    }
  }
}

// ===================================================================================
// 纯函数：输入源描述
// ===================================================================================

function describeSource(source: InputSource): string {
  if (typeof source === 'string') return source;
  if (source instanceof URL) return source.toString();
  if (Buffer.isBuffer(source)) return 'buffer';
  if (typeof source === 'object' && source !== null && 'read' in source)
    return 'stream';
  return 'object';
}

// ===================================================================================
// 纯函数：构建 per-parse 上下文
// ===================================================================================

function buildParseContext(
  options: OpenAPIOptions | undefined,
  logger: AdapterLogger,
): ParseContext {
  const pathClassificationOpts = options?.pathClassification || {};
  const codeGenOpts = options?.codeGeneration || {};
  const outputOpts = codeGenOpts.output || {};

  return {
    namingStyle: codeGenOpts.parameterNamingStyle || 'PascalCase',
    interfaceExportMode: codeGenOpts.interfaceExportMode || 'export',
    typeNamePrefix: codeGenOpts.typeNamePrefix || undefined,
    shouldGenerateSchemas: outputOpts.schemas !== false,
    shouldGenerateInterfaces: outputOpts.interfaces !== false,
    shouldGenerateApis: outputOpts.apis !== false,
    pathClassification: {
      outputPrefix: pathClassificationOpts.outputPrefix || 'api',
      commonPrefix: pathClassificationOpts.commonPrefix || '',
      maxDepth: pathClassificationOpts.maxDepth || 2,
    },
    genericBaseTypes: new Map(),
    genericInfoMap: new Map(),
    schemas: {},
    interfaces: {},
    apis: [],
    logger,
    warnings: options?.warnings,
  };
}

// ===================================================================================
// 纯函数：预处理泛型信息
// ===================================================================================

function preprocessGenericInfo(
  rawDocument: OpenAPIDocument | null,
  ctx: ParseContext,
): void {
  const components = rawDocument?.components as
    | { schemas?: Record<string, Record<string, unknown>> }
    | undefined;
  if (!components?.schemas) return;

  for (const [key, schema] of Object.entries(components.schemas)) {
    const meta = schema['x-apifox-generic'] as ApifoxGenericMeta | undefined;
    if (
      meta &&
      typeof meta.baseType === 'string' &&
      Array.isArray(meta.generics) &&
      meta.generics.every((g) => typeof g === 'string')
    ) {
      // 启用前缀时：与 AST 侧保持一致，原始 key 解码后加前缀，
      // 使 SchemaExtractor / InterfaceGenerator 能用前缀名命中泛型元数据。
      // 未启用前缀时保留历史键，避免改变既有输出。
      const mapKey = ctx.typeNamePrefix
        ? applyTypeNamePrefix(decodeSchemaName(key), ctx.typeNamePrefix)
        : key;
      ctx.genericInfoMap.set(mapKey, meta);
    }
  }
}

// ===================================================================================
// 纯函数：构建提取器
// ===================================================================================

/**
 * 从 components 节点收集 schema 原始名并计算冲突消歧映射。
 *
 * 组件 schema 名在进入生成管线的此处加 `typeNamePrefix`：
 * 映射键、注册表键与源自 schema 的 $ref 都以该名称为准。
 * 参数接口、内联 schema 等 operationId/哈希派生名在各自生成点加前缀。
 * 若输入名已带前缀（异常输入），跳过加前缀并告警，避免双重前缀。
 */
function collectComponentSchemaNames(
  componentsNode: ts.InterfaceDeclaration,
  namingStyle: NamingStyle,
  typeNamePrefix?: string,
  warnings?: WarningsCollector,
): Map<string, string> {
  const names: string[] = [];

  for (const member of componentsNode.members) {
    if (!ts.isPropertySignature(member) || !member.name) continue;
    const propName = (member.name as ts.Identifier).text;
    if (
      propName !== 'schemas' ||
      !member.type ||
      !ts.isTypeLiteralNode(member.type)
    ) {
      continue;
    }

    for (const schemaMember of member.type.members) {
      if (!ts.isPropertySignature(schemaMember) || !schemaMember.name) continue;
      const raw = extractStringFromNode(schemaMember.name);
      if (!raw) continue;

      const decodedName = decodeSchemaName(raw);
      if (hasTypeNamePrefix(decodedName, typeNamePrefix)) {
        console.warn(
          `[openapi] Schema name "${decodedName}" already starts with typeNamePrefix "${typeNamePrefix}"; prefix skipped to avoid duplication.`,
          {
            code: 'OPENAPI_TYPE_NAME_PREFIX_SKIPPED',
            schemaName: decodedName,
            typeNamePrefix,
          },
        );
      }
      names.push(applyTypeNamePrefix(decodedName, typeNamePrefix));
    }
  }

  return resolveComponentSchemaNames(names, namingStyle, warnings);
}

function buildExtractors(
  ctx: ParseContext,
  schemaNameMap?: Map<string, string>,
): Extractors {
  const pathClassifier = new PathClassifier(ctx.pathClassification);
  const genericDetector = new GenericDetector();

  const schemaExtractor = new SchemaExtractor(
    ctx.genericBaseTypes,
    ctx.namingStyle,
    schemaNameMap,
    ctx.typeNamePrefix,
  );
  const interfaceGenerator = new InterfaceGenerator(
    ctx.genericBaseTypes,
    ctx.interfaceExportMode,
    ctx.genericInfoMap,
    ctx.namingStyle,
    schemaNameMap,
    ctx.typeNamePrefix,
  );
  const requestResponseExtractor = new RequestResponseExtractor(
    genericDetector,
    ctx.genericBaseTypes,
    ctx.genericInfoMap,
    ctx.namingStyle,
    ctx.interfaceExportMode,
    schemaExtractor,
    ctx.schemas,
    interfaceGenerator,
    ctx.interfaces,
    schemaNameMap,
    ctx.typeNamePrefix,
  );
  const parameterExtractor = new ParameterExtractor(
    ctx.namingStyle,
    ctx.shouldGenerateSchemas,
    ctx.shouldGenerateInterfaces,
    schemaExtractor,
    interfaceGenerator,
    ctx.typeNamePrefix,
  );
  const apiExtractor = new ApiExtractor(
    pathClassifier,
    parameterExtractor,
    requestResponseExtractor,
  );

  return {
    schemaExtractor,
    interfaceGenerator,
    parameterExtractor,
    requestResponseExtractor,
    apiExtractor,
  };
}

// ===================================================================================
// 纯函数：查找关键 AST 节点
// ===================================================================================

function findKeyNodes(ast: ts.Node[]): KeyASTNodes {
  const result: KeyASTNodes = {};

  for (const node of ast) {
    if (!ts.isInterfaceDeclaration(node)) continue;
    const name = node.name.text;

    if (name === 'paths') result.pathsNode = node;
    else if (name === 'operations') result.operationsNode = node;
    else if (name === 'components') result.componentsNode = node;

    // 早期退出：找到全部三个节点即可
    if (result.pathsNode && result.operationsNode && result.componentsNode) {
      break;
    }
  }

  return result;
}

// ===================================================================================
// 纯函数：执行提取
// ===================================================================================

function runExtraction(
  nodes: KeyASTNodes,
  extractors: Extractors,
  ctx: ParseContext,
): void {
  const { pathsNode, operationsNode, componentsNode } = nodes;
  const {
    apiExtractor,
    parameterExtractor,
    schemaExtractor,
    interfaceGenerator,
  } = extractors;

  // 提取 APIs（优先，以便检测泛型并生成参数 Schema）
  if (pathsNode) {
    if (ctx.shouldGenerateApis) {
      apiExtractor.extractAPIs(
        pathsNode,
        operationsNode,
        ctx.apis,
        ctx.schemas,
        ctx.interfaces,
        ctx.warnings,
      );
    } else {
      // 即使不生成 APIs，也需要提取参数接口。
      // 与 extractAPIs 一致，经 sanitizeOperationId 规范化后再参与
      // operationId 归一化消歧。
      parameterExtractor.extractParametersOnly(
        pathsNode,
        operationsNode,
        ctx.schemas,
        ctx.interfaces,
        ctx.warnings,
      );
    }
  }

  // 提取 schemas
  if (componentsNode && ctx.shouldGenerateSchemas) {
    schemaExtractor.extractSchemas(
      componentsNode,
      ctx.schemas,
      ctx.genericInfoMap,
    );
  }

  // 提取 interfaces
  if (componentsNode && ctx.shouldGenerateInterfaces) {
    interfaceGenerator.generateInterfaceCode(componentsNode, ctx.interfaces);
  }
}

// ===================================================================================
// 纯函数：从原始文档补全 tags
// ===================================================================================

/**
 * 从原始 OpenAPI 文档为每个操作补全 tags。
 *
 * openapi-typescript 生成的 AST 不包含 tags 信息（ast-utils 中 @tags
 * 一直无法命中），而 parse() 已加载原始文档，按 path + method 匹配即可
 * 无损还原。仅在 ApiDefinition 尚无标签时填充，不覆盖已有值。
 */
function enrichTagsFromRawDocument(
  apis: ApiDefinition[],
  rawDocument: OpenAPIDocument | null,
): void {
  if (!rawDocument) return;
  const paths = rawDocument.paths as
    | Record<string, Record<string, { tags?: unknown } | undefined> | undefined>
    | undefined;
  if (!paths) return;

  for (const api of apis) {
    if (api.tags && api.tags.length > 0) continue;
    const operation = paths[api.path]?.[api.method.toLowerCase()];
    const tags = operation?.tags;
    if (Array.isArray(tags) && tags.every((t) => typeof t === 'string')) {
      api.tags = tags;
    }
  }
}

// ===================================================================================
// 原始文档加载（仅抓取一次）
// ===================================================================================

/**
 * 加载原始 OpenAPI 文档（JSON/YAML 解析 + 校验）。
 * 如果失败，返回 null（仅记录 warn，不阻断主流程）。
 *
 * 该函数仅用于 metadata 提取。主流程 (openapiTS) 会复用其结果以避免二次抓取。
 */
async function loadRawDocument(
  source: InputSource,
  logger: AdapterLogger,
  fetchTimeoutMs?: number,
): Promise<OpenAPIDocument | null> {
  try {
    const doc = await loadDocument(source, fetchTimeoutMs);
    if (!isValidOpenAPIDocument(doc)) {
      logger.warn(
        'Loaded document does not look like a valid OpenAPI object.',
        {
          code: 'OPENAPI_METADATA_INVALID_SHAPE',
          typeofResult: typeof doc,
        },
      );
      return null;
    }
    return doc;
  } catch (error) {
    logger.warn(
      'Failed to load raw OpenAPI document for metadata extraction.',
      {
        code: 'OPENAPI_METADATA_LOAD_FAILED',
        errorMessage: error instanceof Error ? error.message : String(error),
      },
    );
    return null;
  }
}

/**
 * 校验加载结果是否为合法的 OpenAPI 文档对象。
 */
function isValidOpenAPIDocument(doc: unknown): doc is OpenAPIDocument {
  return typeof doc === 'object' && doc !== null && !Array.isArray(doc);
}

/**
 * 根据输入源类型加载文档。
 */
async function loadDocument(
  source: InputSource,
  fetchTimeoutMs?: number,
): Promise<unknown> {
  // 1. URL 对象
  if (source instanceof URL) {
    if (source.protocol.startsWith('http')) {
      return fetchWithTimeout(source, fetchTimeoutMs);
    }
    if (source.protocol === 'file:') {
      const { fileURLToPath } = await import('node:url');
      return readAndParseFile(fileURLToPath(source));
    }
    throw new Error(`Unsupported URL protocol: ${source.protocol}`);
  }

  // 2. Buffer
  if (Buffer.isBuffer(source)) {
    return parseContent(source.toString('utf-8'));
  }

  // 3. 字符串 (URL, 文件路径, 或 内容)
  if (typeof source === 'string') {
    return loadFromString(source, fetchTimeoutMs);
  }

  // 4. 对象 (已经是 JSON 对象，排除 Stream)
  if (
    typeof source === 'object' &&
    source !== null &&
    !('read' in source) &&
    !('getReader' in source)
  ) {
    return source;
  }

  // 5. Stream — 已被 openapiTS 消费或无法二次读取
  throw new Error('Cannot re-read Stream input for metadata extraction.');
}

/**
 * 处理字符串输入（URL / 文件路径 / 内联内容）
 *
 * 判断顺序：
 * 1. 显式 http(s):// URL → 远程拉取
 * 2. 具有明显内联内容特征（多行 / 以 { 开头 / 含 openapi: 或 swagger: 关键字）→ 作为内容解析
 * 3. 看起来像文件路径（含路径分隔符或常见文档扩展名）→ 作为文件读取
 * 4. 以上皆不符合 → 最后一次尝试作为内容解析
 *
 * 第 3 步使用较强前置条件，避免对纯单词类输入（如 "users"）发起意外的磁盘 IO。
 */
async function loadFromString(
  source: string,
  fetchTimeoutMs?: number,
): Promise<unknown> {
  // 1. 远程 URL
  if (/^https?:\/\//i.test(source)) {
    return fetchWithTimeout(source, fetchTimeoutMs);
  }

  // 2. 显式的内容特征（多行, 或以 { 开头, 或包含 openapi/swagger 关键字）
  if (
    source.includes('\n') ||
    source.trim().startsWith('{') ||
    source.includes('openapi:') ||
    source.includes('swagger:')
  ) {
    try {
      return parseContent(source);
    } catch {
      // 解析失败，可能是奇怪的文件路径，继续尝试作为文件读取
    }
  }

  // 3. 文件路径前置检查：必须像真正的路径（含分隔符或以常见文档扩展名结尾）
  const looksLikeFilePath =
    source.length < 4096 &&
    (source.includes('/') ||
      source.includes('\\') ||
      /\.(ya?ml|json)$/i.test(source));

  if (looksLikeFilePath) {
    try {
      return await readAndParseFile(source);
    } catch (fileError) {
      // 4. 文件读取失败，最后尝试一次作为内容解析（处理不明显的单行内容）
      try {
        return parseContent(source);
      } catch {
        throw fileError;
      }
    }
  }

  // 5. 完全不像路径，直接尝试作为内容解析
  try {
    return parseContent(source);
  } catch {
    throw new Error(
      `Input string does not look like a URL, file path, or inline OpenAPI content: ${source.slice(0, 80)}`,
    );
  }
}

/**
 * 带超时的 fetch。
 */
async function fetchWithTimeout(
  url: string | URL,
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<unknown> {
  // 验证 timeoutMs 是否为有效的正数
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `fetchTimeoutMs must be a positive number, got ${timeoutMs}`,
    );
  }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch OpenAPI document: ${response.status} ${response.statusText}`,
    );
  }
  const text = await response.text();
  return parseContent(text);
}

/**
 * 从文件读取并解析。
 */
async function readAndParseFile(filePath: string): Promise<unknown> {
  let targetPath = filePath;
  if (targetPath.startsWith('file://')) {
    const { fileURLToPath } = await import('node:url');
    targetPath = fileURLToPath(targetPath);
  }
  const fs = await import('node:fs/promises');
  const text = await fs.readFile(targetPath, 'utf-8');
  return parseContent(text);
}

/**
 * 解析内容 (JSON 或 YAML)。
 * 包含基础校验，确保返回值为合法对象。
 */
function parseContent(text: string): unknown {
  // 优先尝试 JSON
  try {
    return JSON.parse(text);
  } catch {
    // 失败后尝试 YAML
  }

  const yamlResult = loadYaml(text);

  // YAML 可能返回 string / number / null 等非对象值，必须校验
  if (typeof yamlResult !== 'object' || yamlResult === null) {
    const preview = text.length > 80 ? `${text.slice(0, 80)}...` : text;
    throw new Error(
      `Failed to parse content as JSON or YAML object (got ${typeof yamlResult}). Input preview: ${JSON.stringify(preview)}`,
    );
  }

  return yamlResult;
}

// ===================================================================================
// 元数据构建（含敏感信息净化）
// ===================================================================================

/**
 * 构建元数据。
 * 注意：options 在写入前经过 sanitizeOptions 净化，移除 token / apiKey 等敏感键。
 * 可通过 debug.skipMetadataSanitization 选项跳过清理（仅用于调试）。
 */
function buildMetadata(
  source: InputSource,
  options: OpenAPIOptions | undefined,
  rawDocument?: OpenAPIDocument | null,
): Metadata | null {
  const skipSanitization = options?.debug?.skipMetadataSanitization === true;
  const optionsForMetadata = skipSanitization
    ? excludeRuntimePlumbing(options)
    : sanitizeOptions(excludeRuntimePlumbing(options));

  const metadata: Metadata = {
    generatedAt: new Date().toISOString(),
    source: typeof source === 'string' ? source : undefined,
    options: optionsForMetadata,
  };

  if (rawDocument) {
    if (rawDocument.info) {
      metadata.title = rawDocument.info.title;
      metadata.description = rawDocument.info.description;
    }
    if (
      rawDocument.servers &&
      Array.isArray(rawDocument.servers) &&
      rawDocument.servers.length > 0
    ) {
      metadata.baseUrl = rawDocument.servers[0]?.url;
    }
  }
  return metadata;
}

/**
 * 属于运行时管线对象（而非用户配置）的选项键。
 * 这些对象要么携带内部可变状态（如 warnings 收集器的 stats/samples），
 * 要么是函数/依赖注入对象，序列化进 metadata 只会造成输出污染与体积膨胀。
 */
const RUNTIME_PLUMBING_OPTION_KEYS = ['warnings'] as const;

/**
 * 移除不应进入 metadata.options 的运行时管线键。
 */
function excludeRuntimePlumbing(
  options: OpenAPIOptions | undefined,
): OpenAPIOptions | undefined {
  if (!options) return options;
  const rest: Record<string, unknown> = { ...options };
  for (const key of RUNTIME_PLUMBING_OPTION_KEYS) {
    delete rest[key];
  }
  return rest as OpenAPIOptions;
}
