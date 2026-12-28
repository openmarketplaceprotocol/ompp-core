// Lint: likely mistakes only. Layout is not linted; scripts/check.js looks at whitespace.
import js from '@eslint/js';

const node = Object.fromEntries(['process', 'console', 'Buffer', 'URL', 'URLSearchParams', 'fetch', 'Response', 'AbortSignal', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'structuredClone', 'performance'].map((n) => [n, 'readonly']));

export default [
  { ignores: ['node_modules/', '.data/', 'coverage/'] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: node },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error', 'prefer-const': 'error', 'no-eval': 'error', 'no-implied-eval': 'error', 'no-new-func': 'error', 'no-shadow-restricted-names': 'error',
      'no-self-compare': 'error', 'no-template-curly-in-string': 'off', 'no-control-regex': 'off', 'no-promise-executor-return': 'off', 'no-unreachable-loop': 'error', 'no-constant-binary-expression': 'error',
      'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'none' }],
      'no-prototype-builtins': 'error', 'no-await-in-loop': 'off', 'require-atomic-updates': 'off',
    },
  },
];
