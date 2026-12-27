#!/usr/bin/env node
// Changes between memories (`MIRABASE_MEMORY_CONFLICTS`): the labelled pairs of
// apps/mirabase-engine/fixtures/memory-conflicts-v1, and the score of recorded judgements. Makes no request and needs no
// key: someone else asks the model, or runs another system, and records what came back.
//
//   node scripts/quality/memory-conflicts-eval.mjs requests [--split dev|held-out]   one model request per line
//   node scripts/quality/memory-conflicts-eval.mjs cases    [--split dev|held-out]   the memories only, for another system
//   node scripts/quality/memory-conflicts-eval.mjs score <file.jsonl> [--split dev|held-out] [--json]
//
// `requests` prints {"case_id","prompt_version","system","prompt"}: send `system` and `prompt` to the model at temperature 0.
// `cases` prints {"case_id","saved":[...],"new"}: store `saved` in order, then `new`, as one writer.
// The file to score holds one line per case, either {"case_id","reply"} with the model's raw answer, or
// {"case_id","outcome":"replace"|"repeat"|"propose"|"none","neighbour_replaced":true|false}: what became of the pair,
// and whether another of the saved memories was replaced. Tune on `dev`; report `held-out`.
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// The engine's sources name their imports `.js`; without a build the file next to it is `.ts`.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.includes('/apps/mirabase-engine/src/')) {
      const source = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL);
      if (existsSync(fileURLToPath(source))) return next(source.href, context);
    }
    return next(specifier, context);
  },
});

const engine = new URL('../../apps/mirabase-engine/src/', import.meta.url);
const evaluation = await import(new URL('testing/memory-conflicts-eval.ts', engine).href);
const { MEMORY_CONFLICT_PROMPT_VERSION, MEMORY_CONFLICT_SYSTEM_PROMPT } = await import(new URL('prompts/memory-conflict.ts', engine).href);

function fail(message) {
  console.error(message);
  process.exit(2);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { split: { type: 'string' }, json: { type: 'boolean', default: false } },
});
const [command, file] = positionals;
if (values.split !== undefined && !evaluation.SPLITS.includes(values.split)) fail(`--split is one of ${evaluation.SPLITS.join(', ')}`);
const cases = evaluation.loadConflictCases(values.split);
const print = (row) => process.stdout.write(`${JSON.stringify(row)}\n`);
const percent = (value) => (value === null ? '-' : `${(value * 100).toFixed(1)}%`);

if (command === 'requests') {
  for (const one of cases) {
    print({ case_id: one.id, prompt_version: MEMORY_CONFLICT_PROMPT_VERSION, system: MEMORY_CONFLICT_SYSTEM_PROMPT, prompt: evaluation.requestOf(one) });
  }
} else if (command === 'cases') {
  for (const one of cases) print({ case_id: one.id, saved: evaluation.savedTexts(one).texts, new: one.new });
} else if (command === 'score' && file !== undefined) {
  const report = evaluation.scoreConflicts(cases, evaluation.parseJudgements(readFileSync(file, 'utf8')));
  const meetsBar = evaluation.meetsBar(report.all);
  if (values.json) {
    print({ split: values.split ?? 'all', meets_bar: meetsBar, ...report });
  } else {
    const rows = [['all', report.all], ...Object.entries(report.byLanguage), ...Object.entries(report.byCategory)].map(([name, score]) => ({
      group: name, cases: score.cases, 'replace recall': percent(score.replaceRecall), 'noticed at all': percent(score.noticed),
      'wrong replace rate': percent(score.wrongReplaceRate), 'wrong among replaced': percent(score.wrongAmongReplaced), unusable: score.unusable,
    }));
    console.log(`split: ${values.split ?? 'all'}`);
    console.table(rows);
    console.log(`missed: ${report.all.missed.join(' ') || 'none'}\nwrongly replaced: ${report.all.wrong.join(' ') || 'none'}`);
    console.log(`bar (recall at least ${percent(evaluation.REPLACE_RECALL_BAR)}, both wrong shares at most ${percent(evaluation.WRONG_REPLACE_BAR)}): ${meetsBar ? 'met' : 'not met'}`);
  }
} else {
  fail('usage: memory-conflicts-eval.mjs requests | cases | score <file.jsonl>  [--split dev|held-out] [--json]');
}
