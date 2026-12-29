/**
 * 参数提取器
 * 负责从 OpenAPI AST 中提取 API 参数定义（Query, Path, Header, Cookie）
 * 并根据配置生成对应的 Schema 和 Interface
 */

import ts from 'typescript';
import type {
  SchemaDefinition,
  ParametersDefinition,
  NamingStyle,
  WarningsCollector,
} from '@api-codegen-universal/core';
import {
  extractOperationIdReference,
  extractStringFromNode,
  isNonHttpMethodField,
  buildOperationsMap,
} from './ast-utils';
import { NamingUtils } from '../utils/naming-utils';
import {
  resolveOperationIdCollisions,
  sanitizeOperationId,
} from '../utils/operation-id-utils';
import { applyTypeNamePrefix } from '../utils/type-name-prefix';
import type { SchemaExtractor } from './schema-extractor';
import type { InterfaceGenerator } from './interface-generator';

/**
 * 参数提取器类
 */
export class ParameterExtractor {
  private readonly namingStyle: NamingStyle;
  private readonly shouldGenerateSchemas: boolean;
  private readonly shouldGenerateInterfaces: boolean;
  private readonly schemaExtractor: SchemaExtractor;
  private readonly interfaceGenerator: InterfaceGenerator;
  /** 类型声明名统一前缀（undefined = 不添加） */
  private readonly typeNamePrefix?: string;

  constructor(
    namingStyle: NamingStyle,
    shouldGenerateSchemas: boolean,
    shouldGenerateInterfaces: boolean,
    schemaExtractor: SchemaExtractor,
    interfaceGenerator: InterfaceGenerator,
    typeNamePrefix?: string,
  ) {
    this.namingStyle = namingStyle;
    this.shouldGenerateSchemas = shouldGenerateSchemas;
    this.shouldGenerateInterfaces = shouldGenerateInterfaces;
    this.schemaExtractor = schemaExtractor;
    this.interfaceGenerator = interfaceGenerator;
    this.typeNamePrefix = typeNamePrefix;
  }

  /**
   * 只提取参数(不提取完整API)
   * 用于仅需要参数定义的场景
   */
  extractParametersOnly(
    pathsNode: ts.InterfaceDeclaration,
    operationsNode: ts.InterfaceDeclaration | undefined,
    schemas: Record<string, SchemaDefinition>,
    interfaces: Record<string, string>,
    warnings?: WarningsCollector,
  ): void {
    const operationsMap = buildOperationsMap(operationsNode);
    const pendingOperations: Array<{
      path: string;
      method: string;
      operationId: string;
      operationNode: ts.TypeLiteralNode;
    }> = [];

    for (const pathMember of pathsNode.members) {
      if (
        !ts.isPropertySignature(pathMember) ||
        !pathMember.name ||
        !pathMember.type
      )
        continue;

      const path = extractStringFromNode(pathMember.name);
      if (!path || !ts.isTypeLiteralNode(pathMember.type)) continue;

      for (const methodMember of pathMember.type.members) {
        if (
          !ts.isPropertySignature(methodMember) ||
          !methodMember.name ||
          !methodMember.type
        )
          continue;

        const methodName = extractStringFromNode(methodMember.name);
        if (!methodName) continue;
        if (isNonHttpMethodField(methodName)) continue;

        const operationIdRef = extractOperationIdReference(methodMember.type);

        let operationNode: ts.TypeLiteralNode | undefined;
        let operationId = operationIdRef;

        if (operationIdRef && operationsMap.has(operationIdRef)) {
          operationNode = operationsMap.get(operationIdRef)!;
        } else if (ts.isTypeLiteralNode(methodMember.type)) {
          operationNode = methodMember.type;
        }

        if (!operationNode) continue;

        if (!operationId) {
          operationId = `temp_${path}_${methodMember.name.getText()}`;
        }

        // 与 extractAPIs 保持同一规范化，避免参数接口名出现非法字符
        operationId = sanitizeOperationId(operationId);

        pendingOperations.push({
          path,
          method: methodName.toUpperCase(),
          operationId,
          operationNode,
        });
      }
    }

    // 规范化可能引入新的重名（如 get_user{id} 与 get_user_by_id），
    // 需与 extractAPIs 一样先消歧，避免后面的接口静默覆盖前面的接口。
    resolveOperationIdCollisions(pendingOperations, warnings);

    for (const op of pendingOperations) {
      for (const member of op.operationNode.members) {
        if (ts.isPropertySignature(member) && member.name) {
          const propName = (member.name as ts.Identifier).text;
          if (
            propName === 'parameters' &&
            member.type &&
            ts.isTypeLiteralNode(member.type)
          ) {
            this.extractParameters(
              op.operationId,
              member.type,
              schemas,
              interfaces,
            );
          }
        }
      }
    }
  }

  /**
   * 提取参数定义
   */
  extractParameters(
    operationId: string,
    parametersNode: ts.TypeLiteralNode,
    schemas: Record<string, SchemaDefinition>,
    interfaces: Record<string, string>,
  ): ParametersDefinition | undefined {
    const parametersMap: ParametersDefinition = {};
    let hasParameters = false;

    for (const member of parametersNode.members) {
      if (!ts.isPropertySignature(member) || !member.name || !member.type)
        continue;

      const location = (member.name as ts.Identifier).text as
        | 'query'
        | 'path'
        | 'header'
        | 'cookie';

      // never 类型表示该位置没有参数
      if (
        ts.isTypeReferenceNode(member.type) &&
        member.type.typeName.getText() === 'never'
      ) {
        continue;
      }

      if (ts.isTypeLiteralNode(member.type)) {
        const interfaceName = generateParameterInterfaceName(
          operationId,
          location,
          this.namingStyle,
          this.typeNamePrefix,
        );

        if (this.shouldGenerateSchemas) {
          schemas[interfaceName] = this.schemaExtractor.typeNodeToSchema(
            interfaceName,
            member.type,
          );
        }

        if (this.shouldGenerateInterfaces) {
          interfaces[interfaceName] =
            this.interfaceGenerator.generateInterfaceString(
              interfaceName,
              member.type,
              false,
            );
        }

        parametersMap[location] = { type: 'ref', ref: interfaceName };
        hasParameters = true;
      }
    }

    return hasParameters ? parametersMap : undefined;
  }
}

/**
 * 生成参数接口名称
 * 格式：{prefix}{OperationId}{Location}Params
 *
 * 前缀在命名风格转换之后添加，保证前缀按原样保留，
 * 且声明名与 API 参数引用使用同一名称。
 */
function generateParameterInterfaceName(
  operationId: string,
  location: string,
  namingStyle: NamingStyle,
  typeNamePrefix?: string,
): string {
  const locationCapitalized =
    location.charAt(0).toUpperCase() + location.slice(1);
  const baseName = NamingUtils.convert(
    `${operationId}_${locationCapitalized}_Params`,
    namingStyle,
  );
  return applyTypeNamePrefix(baseName, typeNamePrefix);
}
