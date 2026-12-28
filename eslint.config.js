import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
  },
  {
    ignores: ["dist", "node_modules", "src/**/*.bench.ts"],
  },
  {
    extends: [
      js.configs.recommended,
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    files: ["src/**/*.ts"],
    ignores: ["**/__tests__/**", "**/*.test.ts", "**/*.spec.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.node },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/explicit-function-return-type": [
        "error",
        {
          allowExpressions: true,
          allowTypedFunctionExpressions: true,
          allowHigherOrderFunctions: true,
        },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/strict-boolean-expressions": [
        "error",
        {
          allowNullableBoolean: true,
          allowNullableString: true,
          allowNullableNumber: false,
          allowNullableObject: true,
        },
      ],
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/require-await": "error",
      "@typescript-eslint/no-unnecessary-condition": "off",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      // Zero-value behind active TSEnumDeclaration ban in no-restricted-syntax
      "@typescript-eslint/no-unsafe-enum-assignment": "off",
      "@typescript-eslint/no-unsafe-enum-comparison": "off",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        {
          prefer: "type-imports",
          fixStyle: "inline-type-imports",
          disallowTypeAnnotations: true,
        },
      ],
      "@typescript-eslint/consistent-type-exports": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": true,
          "ts-ignore": true,
          "ts-nocheck": true,
          "ts-check": false,
        },
      ],
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "no-restricted-syntax": [
        "error",
        {
          selector: "TSEnumDeclaration",
          message:
            "Use string literal unions or `as const` objects instead of TypeScript enums.",
        },
        {
          selector:
            "CallExpression[callee.object.name='z'][callee.property.name='any']",
          message: "Avoid z.any(); use z.unknown() or an explicit schema.",
        },
        {
          selector:
            "CallExpression[callee.object.object.name='z'][callee.object.property.name='coerce'][callee.property.name='number']",
          message:
            "Avoid z.coerce.number(); use strict decimal/finite integer parsing instead.",
        },
        {
          selector:
            ":function[async=true] CallExpression[callee.property.name=/^(?:exists|stat|lstat|realpath|readdir|readFile|writeFile|open|unlink|rm|mkdir|rename|execFile|spawn)Sync$/]",
          message:
            "Avoid synchronous fs/subprocess calls inside async functions; use fs.promises or async execFile.",
        },
        {
          selector:
            "CallExpression[callee.property.name='extend'][arguments.0.object.name='ErrorResponseFields'][arguments.0.property.name='shape'] > MemberExpression.callee > CallExpression.object[callee.object.name='z'][callee.property.name='object'] > ObjectExpression.arguments > Property[key.name='success']:not(:has(Identifier[name='optional']))",
          message:
            "Do not chain .extend(ErrorResponseFields.shape) after z.object({ success: z.boolean() }); it overwrites required `success` to optional. Use ErrorResponseFields.extend({ ... }) instead.",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "child_process",
              importNames: ["exec", "execSync"],
              message:
                "Use execFile/execFileSync with shell: false and windowsHide: true.",
            },
            {
              name: "node:child_process",
              importNames: ["exec", "execSync"],
              message:
                "Use execFile/execFileSync with shell: false and windowsHide: true.",
            },
          ],
        },
      ],
      "no-empty": "error",
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-new-func": "error",
      "no-proto": "error",
      "no-script-url": "error",
      "no-extend-native": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "prefer-object-has-own": "error",
      "max-lines": [
        "error",
        { max: 500, skipBlankLines: false, skipComments: false },
      ],
      "max-depth": ["error", 4],
      "max-lines-per-function": [
        "error",
        { max: 80, skipBlankLines: true, skipComments: true },
      ],
      "no-await-in-loop": "error",
      "@typescript-eslint/no-unsafe-type-assertion": "error",
      // Prevent console.log() which writes to stdout and corrupts MCP stdio transport
      // Only stderr output (error, warn) is safe for MCP servers
      "no-console": ["error", { allow: ["error", "warn"] }],
    },
  },
  // Shift-left Code Mode isolation boundary: forbid legacy node:vm & worker_threads in src/codemode
  {
    files: ["src/codemode/**/*.ts"],
    ignores: ["**/*.test.ts", "**/*.spec.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "vm",
              message:
                "node:vm is not a security boundary (GHSA-wfqx-f3v9-7x63). Use isolated-vm via src/codemode/sandbox-ivm.ts.",
            },
            {
              name: "node:vm",
              message:
                "node:vm is not a security boundary (GHSA-wfqx-f3v9-7x63). Use isolated-vm via src/codemode/sandbox-ivm.ts.",
            },
            {
              name: "worker_threads",
              message:
                "worker_threads share host fs/net/env capabilities. Use isolated-vm via src/codemode/sandbox-ivm.ts.",
            },
            {
              name: "node:worker_threads",
              message:
                "worker_threads share host fs/net/env capabilities. Use isolated-vm via src/codemode/sandbox-ivm.ts.",
            },
          ],
        },
      ],
    },
  },
  // Shift-left CLI numeric parsing boundary: forbid bare parseInt in CLI parsers
  {
    files: ["src/cli.ts", "src/cli/**/*.ts"],
    ignores: ["**/*.test.ts", "**/*.spec.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "parseInt",
          message:
            "Avoid bare parseInt() in CLI parsing (silently truncates trailing garbage like '3000abc'); use strict decimal validation + Number().",
        },
      ],
    },
  },
  // Test file configuration - catches unused imports/vars but relaxes
  // type-safety rules that conflict with test patterns (mocks, any casts)
  {
    files: ["src/**/__tests__/**/*.ts", "src/**/*.test.ts", "src/**/*.spec.ts"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.node },
    },
    rules: {
      // Core quality rules that should apply to tests
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
    },
  },
  // Scripts configuration (strict unused/any rules while permitting CLI console output)
  {
    files: ["scripts/**/*.ts", "scripts/**/*.mjs"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": "off",
      "no-empty": "error",
      "prefer-object-has-own": "error",
      "max-lines": [
        "error",
        { max: 500, skipBlankLines: false, skipComments: false },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "child_process",
              importNames: ["exec", "execSync"],
              message:
                "Use execFile/execFileSync with shell: false and windowsHide: true.",
            },
            {
              name: "node:child_process",
              importNames: ["exec", "execSync"],
              message:
                "Use execFile/execFileSync with shell: false and windowsHide: true.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "TSEnumDeclaration",
          message:
            "Use string literal unions or `as const` objects instead of TypeScript enums.",
        },
        {
          selector:
            "CallExpression[callee.object.name='z'][callee.property.name='any']",
          message: "Avoid z.any(); use z.unknown() or an explicit schema.",
        },
        {
          selector:
            "CallExpression[callee.object.object.name='z'][callee.object.property.name='coerce'][callee.property.name='number']",
          message:
            "Avoid z.coerce.number(); use strict decimal/finite integer parsing instead.",
        },
      ],
    },
  },
  // Skills configuration (strict unused/any rules for executable skill helpers)
  {
    files: ["skills/**/*.ts", "skills/**/*.mjs"],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-explicit-any": "error",
      "no-console": "off",
      "no-empty": "error",
      "prefer-object-has-own": "error",
      "max-lines": [
        "error",
        { max: 500, skipBlankLines: false, skipComments: false },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "child_process",
              importNames: ["exec", "execSync"],
              message:
                "Use execFile/execFileSync with shell: false and windowsHide: true.",
            },
            {
              name: "node:child_process",
              importNames: ["exec", "execSync"],
              message:
                "Use execFile/execFileSync with shell: false and windowsHide: true.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "TSEnumDeclaration",
          message:
            "Use string literal unions or `as const` objects instead of TypeScript enums.",
        },
        {
          selector:
            "CallExpression[callee.object.name='z'][callee.property.name='any']",
          message: "Avoid z.any(); use z.unknown() or an explicit schema.",
        },
        {
          selector:
            "CallExpression[callee.object.object.name='z'][callee.object.property.name='coerce'][callee.property.name='number']",
          message:
            "Avoid z.coerce.number(); use strict decimal/finite integer parsing instead.",
        },
      ],
    },
  },
);
