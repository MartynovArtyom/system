import ts from 'typescript';

/** src/worker.ts → JavaScript для Cloudflare (ES2022, модуль). Одна функция для сборки и для теста. */
export function transpileDeploy(source) {
  const out = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      removeComments: false,
      verbatimModuleSyntax: false,
    },
  });
  return `// СОБРАНО из ops/watcher/src/worker.ts командой pnpm --filter @system/watcher build:deploy. Руками не править.\n${out.outputText}`;
}
