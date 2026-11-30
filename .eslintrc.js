module.exports = {
  parser: '@typescript-eslint/parser',
  parserOptions: {
    project: 'tsconfig.json',
    tsconfigRootDir: __dirname,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint/eslint-plugin'],
  extends: [
    'plugin:@typescript-eslint/recommended',
    'plugin:prettier/recommended',
  ],
  root: true,
  env: {
    node: true,
    jest: true,
  },
  ignorePatterns: ['.eslintrc.js'],
  rules: {
    '@typescript-eslint/interface-name-prefix': 'off',
    '@typescript-eslint/explicit-function-return-type': 'off',
    '@typescript-eslint/explicit-module-boundary-types': 'off',
    '@typescript-eslint/no-explicit-any': 'off',
  },
  overrides: [
    {
      // domain/application stay framework-free, same as legacy-python's
      // use_cases.py — only infrastructure/presentation/the module may
      // depend on Nest or TypeORM.
      files: ['apps/api/src/**/domain/**/*.ts', 'apps/api/src/**/application/**/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              { group: ['@nestjs/*', 'typeorm', 'class-validator', 'class-transformer'] },
              { group: ['**/infrastructure/**', '**/presentation/**'] },
            ],
          },
        ],
      },
    },
    {
      // a feature's controller must go through its own application layer,
      // never reach into its own infrastructure directly.
      files: ['apps/api/src/**/presentation/**/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          { patterns: [{ group: ['**/infrastructure/**'] }] },
        ],
      },
    },
  ],
};
