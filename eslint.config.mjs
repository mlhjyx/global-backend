// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

/**
 * 团队 lint 闸（flat config，管所有包）。用 typescript-eslint **recommended（非 type-checked）**：
 * 快、无需 parserOptions.project。策略：真·正确性问题拦为 error；风格/存量噪声降为 warn（不阻断 CI，
 * 但持续可见）。格式交给 prettier（eslint-config-prettier 关掉冲突规则）。
 */
export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/*.mjs',
      '**/*.cjs',
      '**/*.d.ts',
      'apps/api/scripts/**', // 独立运维 CLI，API lint 检查 src
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // 存量噪声降为 warn（可见但不阻断）：真源接入/重构时逐步清理
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-empty': ['warn', { allowEmptyCatch: true }], // fail-safe 空 catch 是本仓刻意模式
      'no-useless-assignment': 'warn', // eslint-10 新规则；存量少量命中，降 warn 不阻断、逐步清
      // worker.ts 合法使用 require.resolve 定位 workflow 包
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['apps/api/src/**/*.workflow.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [{
          regex: '^(?:(?:node:)?(?:fs|http|https|http2|net|tls|dns|dgram|child_process|worker_threads)|undici|axios|node-fetch|pg|@prisma/client)(?:/|$)',
          allowTypeImports: true,
          message: '在 Activity 执行 I/O，Workflow 只编排调用。',
        }],
      }],
      'no-restricted-globals': ['error', {
        globals: ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource'],
        checkGlobalObject: true,
      }],
    },
  },
  {
    files: ['apps/api/src/{acquisition,agents,ai-tasks,discovery,enrichment,icp,lead,skills}/**/*.ts'],
    ignores: ['**/*.workflow.ts'],
    rules: {
      'no-restricted-globals': ['error', { globals: ['fetch', 'WebSocket'], checkGlobalObject: true }],
      '@typescript-eslint/no-restricted-imports': ['error', {
        patterns: [{
          regex: '^(?:(?:node:)?(?:http|https|http2|tls)|undici|axios|node-fetch|openai|@anthropic-ai/sdk|@google/genai)(?:/|$)',
          allowTypeImports: true,
          message: '通过现有工具或模型网关调用外部服务。',
        }, {
          regex: '^(?:node:)?net$',
          allowImportNames: ['isIP', 'isIPv4', 'isIPv6'],
          allowTypeImports: true,
        }],
      }],
    },
  },
  {
    // Only these existing network adapters supply an injectable transport.
    files: [
      'apps/api/src/discovery/libpostal-client.ts',
      'apps/api/src/enrichment/finders/{apollo,findymail,hunter,pdl,prospeo}.provider.ts',
      'apps/api/src/enrichment/verification/{emailable,millionverifier,truelist,zerobounce}.provider.ts',
    ],
    rules: {
      'no-restricted-globals': ['error', { globals: ['WebSocket'], checkGlobalObject: true }],
      'no-restricted-syntax': ['error', {
        selector: 'CallExpression[callee.name="fetch"], CallExpression[callee.object.name="globalThis"][callee.property.name="fetch"]',
        message: '使用已注入的 HTTP 传输。',
      }],
    },
  },
);
