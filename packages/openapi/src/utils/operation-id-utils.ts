/**
 * OperationId 消歧工具
 *
 * 背景：operationId 在下游会经过多轮命名变换（NamingUtils.convert、
 * camelCase/PascalCase 等），这些变换都会吞掉 `-`、`_` 等分隔符。
 * 因此两个"原始字符串不同"的 operationId（如 `getUser` 与 `get-user`、
 * 由 `/a-b` 与 `/a/b` 生成的 id）可能在下游坍缩成同一个标识符，
 * 导致同一输出文件中出现重复的函数名/类型名。
 *
 * 本模块以"归一化后的 key"（小写、仅保留字母数字）为唯一性基准，
 * 在派生类型名之前完成消歧，保证 operationId 在常见命名变换下仍然唯一。
 */

import type { WarningsCollector } from '@api-codegen-universal/core';

/** 参与消歧的最小操作描述 */
export interface OperationRef {
  path: string;
  method: string;
  operationId: string;
}

/** 非法字符：仅保留字母、数字及 NamingUtils.convert 识别的分隔符 `_`、`-` */
const ILLEGAL_OPERATION_ID_CHARS_RE = /[^A-Za-z0-9_-]/g;

/** 路径参数占位符：{id}、{user-id} 等 */
const PATH_PARAM_PLACEHOLDER_RE = /\{([^{}]*)\}/g;

/** 参数名内的非法字符：`{user-id}` 归一化为 `user_id`，避免残留分隔符 */
const PARAM_NAME_ILLEGAL_CHARS_RE = /[^A-Za-z0-9]/g;

/** 清洗后为空时的兜底 operationId */
const FALLBACK_OPERATION_ID = 'operation';

/**
 * 规范化 operationId 中的非法字符。
 *
 * 背景：Apifox 等来源的 operationId 常由 method + path 拼接而来，
 * 路径参数占位符 `{id}` 会被原样保留（如 `get_api_news_download{id}`）。
 * 这些字符会沿 operationId 流入参数接口、请求体、响应与内联 schema 的类型名，
 * 产出 `...Download{id}PathParams` 之类的非法 TypeScript 标识符。
 *
 * 规则（ASCII 规范化）：
 * - `{param}` → `_by_${param}`（参数名内非法字符转 `_`），与 `generateOperationId` 的 `ById` 语义对齐；
 * - 其余不在 `[A-Za-z0-9_-]` 内的字符（`.`、`:`、空格、`/`、`$`、Unicode 等）→ `_`；
 * - 合并连续 `_` 并去掉首尾 `_`、`-`；
 * - 以数字开头时前缀 `api_`，空结果回退为 `operation`；
 * - 已是规范形式（仅含 `[A-Za-z0-9_-]`、无首尾 `_`/`-`、无连续 `_`）的 operationId 原样返回。
 */
export function sanitizeOperationId(operationId: string): string {
  let result = operationId.replace(
    PATH_PARAM_PLACEHOLDER_RE,
    (_match: string, param: string) =>
      `_by_${param.replace(PARAM_NAME_ILLEGAL_CHARS_RE, '_')}`,
  );

  result = result
    .replace(ILLEGAL_OPERATION_ID_CHARS_RE, '_')
    .replace(/_+/g, '_')
    .replace(/^[-_]+|[-_]+$/g, '');

  if (!result) return FALLBACK_OPERATION_ID;
  if (/^[0-9]/.test(result)) result = `api_${result}`;
  return result;
}

/**
 * 计算 operationId 的归一化 key。
 * 与 lodash camelCase / NamingUtils.convert 的坍缩行为保持一致：
 * 大小写与分隔符差异全部抹平，只保留字母数字。
 */
export function normalizeOperationIdKey(operationId: string): string {
  return operationId.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * 保证所有 operationId 在归一化后唯一（原地修改）。
 *
 * 规则：
 * - 归一化 key 相同的操作视为冲突组；
 * - 组内按 `(path, method)` 字典序排序，第一个保留原名，其余追加数字后缀
 *   `2`、`3`…（排序保证结果与文档顺序无关）；
 * - 每次重命名通过 warnings 记录（复用 renamedDuplicateOperationIds 统计）。
 */
export function resolveOperationIdCollisions<T extends OperationRef>(
  operations: T[],
  warnings?: WarningsCollector,
): void {
  if (operations.length === 0) return;

  const takenKeys = new Set<string>();
  const groupsByKey = new Map<string, T[]>();

  for (const op of operations) {
    const key = normalizeOperationIdKey(op.operationId);
    takenKeys.add(key);
    const group = groupsByKey.get(key);
    if (group) group.push(op);
    else groupsByKey.set(key, [op]);
  }

  for (const group of groupsByKey.values()) {
    if (group.length < 2) continue;

    const sorted = [...group].sort(
      (a, b) =>
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        (a.method < b.method ? -1 : a.method > b.method ? 1 : 0),
    );

    for (const op of sorted.slice(1)) {
      const original = op.operationId;
      let n = 2;
      let next = `${original}${n}`;
      while (takenKeys.has(normalizeOperationIdKey(next))) {
        n += 1;
        next = `${original}${n}`;
      }

      op.operationId = next;
      takenKeys.add(normalizeOperationIdKey(next));

      warnings?.addDuplicateOperationId({
        from: original,
        to: next,
        path: op.path,
        method: op.method,
      });
    }
  }
}
