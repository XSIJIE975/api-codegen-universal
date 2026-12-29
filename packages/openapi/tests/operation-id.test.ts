import { test, expect } from '@rstest/core';
import { OpenAPIAdapter } from '../src';
import {
  resolveOperationIdCollisions,
  sanitizeOperationId,
} from '../src/utils/operation-id-utils';
import {
  createAdapterLogger,
  createWarningsCollector,
} from '@api-codegen-universal/core';

const okResponse = {
  '200': {
    description: 'ok',
    content: {
      'application/json': { schema: { type: 'string' } },
    },
  },
};

function buildDoc(paths: Record<string, Record<string, unknown>>) {
  return {
    openapi: '3.0.0',
    info: { title: 'OperationId Test API', version: '1.0.0' },
    paths,
  };
}

test('separator-variant paths get unique operationIds (real-world collision case)', async () => {
  const doc = buildDoc({
    // `-` 分隔：按 (path, method) 字典序排在 `/` 分隔之前（`-` < `/`），保留原名
    '/service/hiagent-convert-file-to-jsonl': {
      post: {
        summary: 'convert',
        parameters: [
          { name: 'fileName', in: 'query', schema: { type: 'string' } },
        ],
        responses: okResponse,
      },
    },
    // `/` 分隔：归一化后与上面同名，追加数字后缀消歧
    '/service/hiagent/convert-file-to-jsonl': {
      post: {
        summary: 'convertFileToJsonl',
        parameters: [
          { name: 'tagKey', in: 'query', schema: { type: 'string' } },
          { name: 'tagValue', in: 'query', schema: { type: 'string' } },
        ],
        responses: okResponse,
      },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc);

  const dashApi = result.apis.find(
    (a) => a.path === '/service/hiagent-convert-file-to-jsonl',
  );
  const slashApi = result.apis.find(
    (a) => a.path === '/service/hiagent/convert-file-to-jsonl',
  );

  expect(dashApi?.operationId).toBe('postServiceHiagentConvertFileToJsonl');
  expect(slashApi?.operationId).toBe('postServiceHiagentConvertFileToJsonl2');

  // 类型名与消歧后的 operationId 保持同步
  expect(
    result.schemas['PostServiceHiagentConvertFileToJsonlQueryParams'],
  ).toBeDefined();
  expect(
    result.schemas['PostServiceHiagentConvertFileToJsonl2QueryParams'],
  ).toBeDefined();
  expect(slashApi?.parameters?.query?.ref).toBe(
    'PostServiceHiagentConvertFileToJsonl2QueryParams',
  );
});

test('collision resolution is deterministic regardless of document order', async () => {
  const doc = buildDoc({
    '/service/hiagent/convert-file-to-jsonl': {
      post: { responses: okResponse },
    },
    '/service/hiagent-convert-file-to-jsonl': {
      post: { responses: okResponse },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc);

  const slashApi = result.apis.find(
    (a) => a.path === '/service/hiagent/convert-file-to-jsonl',
  );
  expect(slashApi?.operationId).toBe('postServiceHiagentConvertFileToJsonl2');
});

test('provided operationIds that normalize to the same key are disambiguated', async () => {
  const doc = buildDoc({
    '/users-list': {
      get: { operationId: 'get-user', responses: okResponse },
    },
    '/users': {
      get: { operationId: 'getUser', responses: okResponse },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc);

  const byId = (id: string) => result.apis.find((a) => a.operationId === id);
  expect(byId('getUser')?.path).toBe('/users');
  expect(byId('get-user2')?.path).toBe('/users-list');
});

test('generateOperationId splits segments on - and _', async () => {
  const doc = buildDoc({
    '/users/{id}': { get: { responses: okResponse } },
    '/files/{file_id}/download': { get: { responses: okResponse } },
    '/service/api/iic/ccmOpinionData/add-or_update': {
      post: { responses: okResponse },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc);

  const byId = (id: string) => result.apis.find((a) => a.operationId === id);
  expect(byId('getUsersById')?.path).toBe('/users/{id}');
  // {param} 段仅首字母大写（保持既有行为），其余段按 -/_ 拆词
  expect(byId('getFilesByFile_idDownload')?.path).toBe(
    '/files/{file_id}/download',
  );
  expect(byId('postServiceApiIicCcmOpinionDataAddOrUpdate')?.path).toBe(
    '/service/api/iic/ccmOpinionData/add-or_update',
  );
});

test('renames are recorded through the warnings collector', async () => {
  const doc = buildDoc({
    '/service/hiagent-convert-file-to-jsonl': {
      post: { responses: okResponse },
    },
    '/service/hiagent/convert-file-to-jsonl': {
      post: { responses: okResponse },
    },
  });

  const warnMetas: Array<Record<string, unknown>> = [];
  const warnings = createWarningsCollector({
    logger: createAdapterLogger(
      {
        logLevel: 'warn',
        logger: {
          warn: (msg, meta) => {
            void msg;
            if (meta) warnMetas.push(meta);
          },
        },
      },
      { adapter: 'openapi', source: 'test' },
    ),
    code: 'OPENAPI_WARNINGS_SUMMARY',
  });

  const adapter = new OpenAPIAdapter();
  await adapter.parse(doc, { warnings });

  warnings.flush({ validation: 'enabled' });

  expect(warnMetas.length).toBe(1);
  const stats = warnMetas[0].stats as {
    renamedDuplicateOperationIds?: number;
  };
  expect(stats.renamedDuplicateOperationIds).toBe(1);
  const samples = warnMetas[0].samples as {
    duplicateOperationIds?: Array<{
      from: string;
      to: string;
      path: string;
      method: string;
    }>;
  };
  expect(samples.duplicateOperationIds?.[0]).toEqual({
    from: 'postServiceHiagentConvertFileToJsonl',
    to: 'postServiceHiagentConvertFileToJsonl2',
    path: '/service/hiagent/convert-file-to-jsonl',
    method: 'POST',
  });
});

test('resolveOperationIdCollisions avoids suffix keys already taken by other operations', () => {
  const ops = [
    { path: '/c', method: 'GET', operationId: 'x2' },
    { path: '/a', method: 'GET', operationId: 'x' },
    { path: '/b', method: 'GET', operationId: 'X' },
  ];

  resolveOperationIdCollisions(ops);

  // /a 保留 'x'；/b 的 'X' 归一化后与 'x' 冲突，且后缀 '2' 已被 /c 的 'x2' 占用，顺延为 'X3'
  expect(ops.map((o) => o.operationId).sort()).toEqual(['X3', 'x', 'x2']);
  expect(ops.find((o) => o.path === '/a')?.operationId).toBe('x');
  expect(ops.find((o) => o.path === '/b')?.operationId).toBe('X3');
  expect(ops.find((o) => o.path === '/c')?.operationId).toBe('x2');
});

// ===================================================================================
// operationId 非法字符规范化
// ===================================================================================

test('sanitizeOperationId normalizes placeholders and illegal characters', () => {
  expect(sanitizeOperationId('get_api_np_news_task_media_download{id}')).toBe(
    'get_api_np_news_task_media_download_by_id',
  );
  expect(sanitizeOperationId('get_user_{user-id}')).toBe('get_user_by_user_id');
  expect(sanitizeOperationId('get.user:info space/path')).toBe(
    'get_user_info_space_path',
  );
  expect(sanitizeOperationId('2fa_login')).toBe('api_2fa_login');
  expect(sanitizeOperationId('-2fa')).toBe('api_2fa');
  expect(sanitizeOperationId('---')).toBe('operation');
  expect(sanitizeOperationId('get_{id')).toBe('get_id');
  expect(sanitizeOperationId('get$User')).toBe('get_User');
  expect(sanitizeOperationId('get_user_{ID}')).toBe('get_user_by_ID');
  expect(sanitizeOperationId('')).toBe('operation');
  expect(sanitizeOperationId('获取用户')).toBe('operation');
  expect(sanitizeOperationId('...')).toBe('operation');
  // 已规范的 operationId 保持不变
  expect(sanitizeOperationId('getUser')).toBe('getUser');
  expect(sanitizeOperationId('get-user')).toBe('get-user');
  expect(sanitizeOperationId('post_service_hiagent')).toBe(
    'post_service_hiagent',
  );
  // 首尾/连续分隔符会被规整
  expect(sanitizeOperationId('_getUser_')).toBe('getUser');
  expect(sanitizeOperationId('get__user')).toBe('get_user');
  // 幂等
  const once = sanitizeOperationId('get_api_download{id}');
  expect(sanitizeOperationId(once)).toBe(once);
});

test('operationId containing {id} produces valid interface names in every naming style', async () => {
  const doc = buildDoc({
    '/api/np/news-task/media/download/{id}': {
      get: {
        operationId: 'get_api_np_news_task_media_download{id}',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: okResponse,
      },
    },
  });

  const expectedRefs = {
    PascalCase: 'GetApiNpNewsTaskMediaDownloadByIdPathParams',
    camelCase: 'getApiNpNewsTaskMediaDownloadByIdPathParams',
    snake_case: 'get_api_np_news_task_media_download_by_id_path_params',
  } as const;

  for (const parameterNamingStyle of [
    'PascalCase',
    'camelCase',
    'snake_case',
  ] as const) {
    const adapter = new OpenAPIAdapter();
    const result = await adapter.parse(doc, {
      codeGeneration: { parameterNamingStyle },
    });
    const api = result.apis[0]!;
    const ref = api.parameters?.path?.ref;
    const expected = expectedRefs[parameterNamingStyle];

    expect(ref).toBe(expected);
    expect(ref).toMatch(/^[A-Za-z_$][\w$]*$/);
    expect(ref).not.toMatch(/[{}]/);
    expect(result.interfaces[expected]).toBeDefined();
    expect(result.schemas[expected]).toBeDefined();
  }
});

test('operationId with multiple placeholders keeps By... semantics', async () => {
  const doc = buildDoc({
    '/users/{user-id}/posts/{post-id}': {
      get: {
        operationId: 'get_user_{user-id}_post_{post-id}',
        parameters: [
          {
            name: 'user-id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
          {
            name: 'post-id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: okResponse,
      },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc);
  const api = result.apis[0]!;

  expect(api.operationId).toBe('get_user_by_user_id_post_by_post_id');
  expect(api.parameters?.path?.ref).toBe(
    'GetUserByUserIdPostByPostIdPathParams',
  );
});

test('operationId with {id} composes with typeNamePrefix', async () => {
  const doc = buildDoc({
    '/api/np/news-task/media/download/{id}': {
      get: {
        operationId: 'get_api_np_news_task_media_download{id}',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: okResponse,
      },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc, {
    codeGeneration: {
      interfaceExportMode: 'declare',
      parameterNamingStyle: 'PascalCase',
      typeNamePrefix: 'NewsPublicity',
    },
  });
  const api = result.apis[0]!;
  const ref = 'NewsPublicityGetApiNpNewsTaskMediaDownloadByIdPathParams';

  expect(api.parameters?.path?.ref).toBe(ref);
  expect(result.interfaces[ref]).toContain(`declare interface ${ref}`);
});

test('operationId with {id} does not leak illegal characters into request/response schema names', async () => {
  const doc = buildDoc({
    '/api/np/news-task/media/download/{id}': {
      post: {
        operationId: 'post_api_np_news_task_media_download{id}',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { name: { type: 'string' } },
              },
            },
          },
        },
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { url: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc);
  const api = result.apis[0]!;
  const names = [
    ...Object.keys(result.interfaces),
    ...Object.keys(result.schemas),
    api.requestBody?.content?.['application/json']?.schema.ref,
    api.responses['200']?.content?.['application/json']?.schema.ref,
  ].filter((name): name is string => !!name);

  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    expect(name).not.toMatch(/[{}]/);
    expect(name).toMatch(/^[A-Za-z_$][\w$]*$/);
  }
  expect(api.requestBody?.content?.['application/json']?.schema.ref).toBe(
    'PostApiNpNewsTaskMediaDownloadById_application_json_RequestBody',
  );
  expect(api.responses['200']?.content?.['application/json']?.schema.ref).toBe(
    'PostApiNpNewsTaskMediaDownloadById_Response_application_json',
  );
});

test('collisions introduced by sanitization are still disambiguated', async () => {
  const doc = buildDoc({
    '/a': {
      get: { operationId: 'get_user{id}', responses: okResponse },
    },
    '/b': {
      get: { operationId: 'get_user_by_id', responses: okResponse },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc);

  const a = result.apis.find((api) => api.path === '/a')!;
  const b = result.apis.find((api) => api.path === '/b')!;

  expect(a.operationId).toBe('get_user_by_id');
  expect(b.operationId).toBe('get_user_by_id2');
});

test('fallback generateOperationId output is sanitized for illegal path characters', async () => {
  const doc = buildDoc({
    '/files/{file.name}': { get: { responses: okResponse } },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc);

  expect(result.apis[0]?.operationId).toBe('getFilesByFile_name');
});

test('hyphenated operationId stays valid under snake_case', async () => {
  const doc = buildDoc({
    '/users': {
      get: {
        operationId: 'get-user',
        parameters: [{ name: 'id', in: 'query', schema: { type: 'string' } }],
        responses: okResponse,
      },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc, {
    codeGeneration: { parameterNamingStyle: 'snake_case' },
  });
  const api = result.apis[0]!;

  expect(api.operationId).toBe('get-user');
  expect(api.parameters?.query?.ref).toBe('get_user_query_params');
  expect(result.interfaces['get_user_query_params']).toBeDefined();
});

test('parameter-only extraction sanitizes operationId with {id}', async () => {
  const doc = buildDoc({
    '/api/np/news-task/media/download/{id}': {
      get: {
        operationId: 'get_api_np_news_task_media_download{id}',
        parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
        responses: okResponse,
      },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc, {
    codeGeneration: { output: { apis: false } },
  });

  expect(result.apis).toEqual([]);
  expect(
    result.interfaces['GetApiNpNewsTaskMediaDownloadByIdQueryParams'],
  ).toBeDefined();
});

test('parameter-only extraction disambiguates collisions introduced by sanitization', async () => {
  const doc = buildDoc({
    '/a': {
      get: {
        operationId: 'get_user{id}',
        parameters: [{ name: 'a', in: 'query', schema: { type: 'string' } }],
        responses: okResponse,
      },
    },
    '/b': {
      get: {
        operationId: 'get_user_by_id',
        parameters: [{ name: 'b', in: 'query', schema: { type: 'string' } }],
        responses: okResponse,
      },
    },
  });

  const adapter = new OpenAPIAdapter();
  const result = await adapter.parse(doc, {
    codeGeneration: { output: { apis: false } },
  });

  expect(result.apis).toEqual([]);
  expect(result.interfaces['GetUserByIdQueryParams']).toBeDefined();
  expect(result.interfaces['GetUserById2QueryParams']).toBeDefined();
  expect(result.schemas['GetUserByIdQueryParams']).toBeDefined();
  expect(result.schemas['GetUserById2QueryParams']).toBeDefined();
});
