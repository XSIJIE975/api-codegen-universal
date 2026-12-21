# api-codegen-universal

A universal API code generator adapter that converts OpenAPI (Swagger) and Apifox definitions into standardized TypeScript type definitions and API metadata.

This library serves as a low-level adapter, responsible for parsing and extracting data. The generated standard output can be used by upper-layer CLI tools or scripts to generate specific API request code.

[中文文档](./README.zh-CN.md)

## Features

- **Multi-Source Support**: Supports OpenAPI 3.0/3.1 (JSON/YAML), remote URLs, and direct synchronization with Apifox projects.
- **Type Generation**: Generates precise TypeScript interface definitions based on AST, supporting complex nesting.
- **Generic Restoration**: Intelligently identifies and restores flattened generic structures (e.g., restoring `Page_User_` or `Page«User»` to `Page<User>`).
- **Path Analysis**: Automatically analyzes the module to which the API belongs based on the URL path and generates hierarchical directory structure suggestions.
- **Apifox Integration**: Automatically fixes and adapts non-standard OpenAPI formats exported by Apifox.

## Installation

```bash
npm install api-codegen-universal
# or
pnpm add api-codegen-universal
```

## Usage

### Basic Usage (OpenAPI)

```typescript
import { OpenAPIAdapter } from 'api-codegen-universal';

const adapter = new OpenAPIAdapter();

// Parse local file
const result = await adapter.parse('./swagger.json');

// Parse remote URL
// const result = await adapter.parse('https://petstore3.swagger.io/api/v3/openapi.json');

console.log(result.schemas); // Structured Schema definitions
console.log(result.interfaces); // TypeScript interface code
console.log(result.apis); // List of API operations
```

### Apifox Project Synchronization

```typescript
import { ApifoxAdapter } from 'api-codegen-universal';

const adapter = new ApifoxAdapter();

const result = await adapter.parse({
  projectId: 'YOUR_PROJECT_ID',
  token: 'YOUR_ACCESS_TOKEN',
});
```

## Configuration Options

The `parse` method accepts a second argument to configure the generation behavior:

```typescript
import { OpenAPIAdapter } from 'api-codegen-universal';

const adapter = new OpenAPIAdapter();

await adapter.parse(source, {
  // Path classification configuration
  pathClassification: {
    outputPrefix: 'api', // Output directory prefix (default: 'api')
    commonPrefix: '/api/v1', // Common path prefix to remove (e.g., '/api/v1/users' -> 'users')
    maxDepth: 2, // Maximum directory depth for classification (default: 2)
  },

  // Code generation configuration
  codeGeneration: {
    // Naming style for parameter interfaces: 'PascalCase' | 'camelCase' | 'snake_case'
    parameterNamingStyle: 'PascalCase',

    // Interface export mode: 'export' (default) | 'declare' (for .d.ts files)
    interfaceExportMode: 'export',

    // Unified prefix for generated type declaration names (default: undefined)
    // Use it when several projects emit global `declare` declarations side by side:
    // 'Demo' => PageDTO becomes DemoPageDTO (refs and split type file names follow)
    typeNamePrefix: 'Demo',

    // Output control: toggle specific parts of the output
    output: {
      schemas: true, // Generate structured schema definitions
      interfaces: true, // Generate TypeScript interface code
      apis: true, // Generate API operation details
    },
  },

  // Custom type transformation (passed to openapi-typescript)
  transform(schemaObject, metadata) {
    // Example: Convert 'format: date-time' to JavaScript Date object
    if (schemaObject.format === 'date-time') {
      return metadata.ts.factory.createTypeReferenceNode(
        metadata.ts.factory.createIdentifier('Date'),
      );
    }
  },
});
```

### Type name prefix (`typeNamePrefix`)

When multiple projects generate API types into the same global scope with
`interfaceExportMode: 'declare'`, schemas with the same name (for example
`PageDTO` or `IdDTO`) are merged and can conflict. Set `codeGeneration.typeNamePrefix`
to isolate each project's type declarations:

```typescript
await adapter.parse(source, {
  codeGeneration: {
    interfaceExportMode: 'declare',
    typeNamePrefix: 'Demo',
  },
});
```

- The prefix is applied once when names enter the generator, so `interfaces` /
  `schemas` keys, `$ref` references, generic composition names and downstream
  `{TypeName}.d.ts` file names all use the prefixed name naturally.
- All generated declaration names are covered: component schemas plus
  operation-derived parameter interfaces, inline request/response schemas and
  anonymous hash-named schemas.
- Names that already start with the prefix are left unchanged and reported with
  `console.warn`, preventing double prefixes such as `DemoDemoPageDTO`.
- This is a type-level rename, not a text replacement: runtime value calls such as
  `Number(x)` are untouched. A schema literally named `Number` is emitted as
  `DemoNumber` together with all of its type references.

### Logging (logLevel / logger / logSampleLimit)

All adapters support a unified set of logging options on `parse(source, options)`:

- `logLevel?: 'silent' | 'error' | 'warn' | 'info' | 'debug'` (default: `'error'`)
  - `silent`: no output
  - `error`: errors only
  - `warn`: warnings + errors (Apifox warnings summary requires at least `warn`)
  - `info` / `debug`: more verbose output
- `logger?: { debug?; info?; warn?; error? }`
  - default format is `console.<level>(message, meta)` (`meta` is a structured object for filtering/collection)
  - inject your own logger (write to file, integrate pino/winston, ship to observability, etc.)
- `logSampleLimit?: number` (default: `10`)
  - caps the amount of `samples` included in warnings summaries
  - set to `0` to disable samples (stats are still reported)

> Note: adapters generally **do not** print errors by default (they throw). If you want error logs, `try/catch` in your app and log there.

#### Event codes (`meta.code`)

- `APIFOX_WARNINGS_SUMMARY`
  - Aggregated compatibility-fix warnings from the Apifox adapter.
  - Emitted as **one** warn at the end of `parse` (Scheme A).
  - Important `meta` fields:
    - `adapter`: `apifox`
    - `source`: `Apifox Project <id>`
    - `durationMs`: parse duration in ms
    - `stats`: counters (e.g. `fixedNullTypes` / `fixedBrokenRefs` / `renamedDuplicateOperationIds` / `renamedGenericSchemas` / `validation`)
    - `samples`: capped by `logSampleLimit` (e.g. `brokenRefs` / `renamedSchemas` / `duplicateOperationIds`)
- `OPENAPI_METADATA_LOAD_FAILED`
  - Warn emitted when the OpenAPI adapter fails to load the _raw_ document for metadata extraction (does not block parsing).
  - `meta` shape: `{ code: 'OPENAPI_METADATA_LOAD_FAILED', errorMessage: string }`

#### Example: capture warnings summary via a custom logger

```typescript
import { ApifoxAdapter } from 'api-codegen-universal';

const adapter = new ApifoxAdapter();

const warnCalls: Array<{ message: string; meta?: Record<string, unknown> }> =
  [];

await adapter.parse(
  { projectId: 'YOUR_PROJECT_ID', token: 'YOUR_ACCESS_TOKEN' },
  {
    logLevel: 'warn',
    logSampleLimit: 5,
    logger: {
      warn: (message, meta) => {
        warnCalls.push({ message, meta });
      },
    },
  },
);

// warnCalls[0]?.meta?.code === 'APIFOX_WARNINGS_SUMMARY'
```

### Apifox Configuration

When using `ApifoxAdapter`, the first argument is a configuration object:

```typescript
import { ApifoxAdapter } from 'api-codegen-universal';

const adapter = new ApifoxAdapter();

await adapter.parse(
  {
    projectId: 'YOUR_PROJECT_ID', // Required: Apifox Project ID
    token: 'YOUR_ACCESS_TOKEN', // Required: Apifox Access Token

    // Optional: Export scope configuration
    exportOptions: {
      // Optional: Specify module / branch / environments
      // moduleId: 123456,
      // branchId: 123,
      // environmentIds: [456],
      scope: {
        type: 'ALL', // 'ALL' | 'SELECTED_ENDPOINTS' | 'SELECTED_TAGS' | 'SELECTED_FOLDERS'
        // selectedEndpointIds: [123, 456],
        // selectedTags: ['public'],
        // selectedFolderIds: [789]
      },
      // Optional: Specify OpenAPI version
      oasVersion: '3.0',
    },
  },
  {
    // Supports all OpenAPIAdapter options here (pathClassification, codeGeneration, etc.)
  },
);
```

## Output Structure

The parsing result (`StandardOutput`) contains the following core fields:

- **`schemas`**: A record of structured schema definitions. Useful for runtime validation or form generation.
- **`interfaces`**: A record of generated TypeScript interface code strings. Can be directly written to `.ts` files.
- **`apis`**: An array of API operation details, including:
  - `path`: API URL path.
  - `method`: HTTP method.
  - `operationId`: Unique operation ID.
  - `parameters`: Request parameters (query, path, header, cookie).
  - `requestBody`: Request body definition.
  - `responses`: Response definitions.
  - `category`: Suggested file path and module classification based on `pathClassification` rules.
- **`metadata`**: Basic information about the API source (title, version, base URL, etc.).

## License

MIT
