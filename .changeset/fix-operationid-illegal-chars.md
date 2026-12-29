---
'api-codegen-universal': patch
---

修复 `operationId` 含 `{id}` 等非法字符时生成非法 TypeScript 类型名的问题

Apifox 导出的 `operationId` 会保留路径参数占位符（如 `get_api_np_news_task_media_download{id}`）。此前，这个字符串会直接用于参数接口、请求体、响应与内联 schema 的类型名，生成 `...Download{id}PathParams` 等非法 TypeScript 标识符，导致 Prettier / ESLint 解析失败。修复后，解析阶段会统一规范化 `operationId`：

- `{param}` 转为 `_by_${param}`：`get_api_np_news_task_media_download{id}` → `get_api_np_news_task_media_download_by_id`，PascalCase 下的参数接口名恢复为 `GetApiNpNewsTaskMediaDownloadByIdPathParams`，与按路径自动生成的 `ById` 命名保持一致；`{user-id}` 这类参数名内的 `-` 会归一化为 `user_id`。
- 其余不在 `[A-Za-z0-9_-]` 内的字符（`.`、`:`、空格、`/`、`$`、Unicode 等）统一转为 `_`，合并连续下划线并去除首尾的 `_`、`-`；以数字开头时补 `api_` 前缀，清洗后为空则回退为 `operation`。例如 `get.user:info space/path` → `get_user_info_space_path`，`2fa_login` → `api_2fa_login`。
- 已符合规范的 `operationId` 保持不变，例如 `getUser`、`get-user`、`post_service_hiagent`。
- 请求体、响应与内联 schema 的类型名同步不再包含 `{}`，例如 `PostApiNpNewsTaskMediaDownloadById_application_json_RequestBody`。
- 规范化后产生的重名（如 `get_user{id}` 与 `get_user_by_id`）会按现有去重规则追加数字后缀（`get_user_by_id2`），并计入重复 operationId 的 warnings。
- 修复 `snake_case` 命名风格下连字符 `-` 未被拆分的问题：`get-user` 的参数接口名由非法的 `get-user_query_params` 变为 `get_user_query_params`。
- 修复 `codeGeneration.output.apis: false` 仅提取参数模式下，规范化后的重名 `operationId` 未去重、后一个参数接口静默覆盖前一个的问题；该模式现在同样会执行规范化与去重，生成 `GetUserByIdQueryParams` 与 `GetUserById2QueryParams`。

升级方式：`pnpm update api-codegen-universal`（或使用对应包管理器更新），然后重新生成产物。
