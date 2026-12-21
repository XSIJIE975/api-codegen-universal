---
'api-codegen-universal': patch
---

修复 Apifox 导出时 `branchId`、`environmentIds`、`moduleId` 不生效的问题

通过 `exportOptions` 指定模块、分支或环境时，这三个选项此前被忽略，导出始终使用 Apifox 的默认设置：

- 指定 `moduleId` 时仍导出默认模块；
- 指定 `branchId` 时仍导出主分支；
- 指定 `environmentIds` 时环境变量不生效。

修复后，显式传入的 `branchId`、`environmentIds`、`moduleId` 会原样带入 Apifox `export-openapi` 请求。未传入或显式设为 `undefined`/`null` 时不会发送该字段，与原有默认行为一致；`0`、空数组等合法值仍会正常传递。
