import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

// Reads every SQL-looking string and template literal out of src/, for the test that
// compares the campus SQL rewrite with its reference implementation.

const SQL_TEXT = /\b(?:select|insert\s+(?:or\s+\w+\s+)?into|update|delete\s+from|from|join|with|returning|on\s+conflict)\b/i;
const STATEMENT = /^\s*(?:--[^\n]*\n\s*)*(?:select|insert|update|delete|with)\b/i;

// What an interpolation stands for when its value is not a constant in the same file.
// Each template literal is expanded once per filler.
/** Fillers that are whole clauses. Inside a column or value list they make SQL no caller writes. */
export const CLAUSE_FILLERS = ["AND status IN ('a', ?2)", 'JOIN events e ON e.id = t.id'];
const FILLERS = ['1', '', 'groups', ...CLAUSE_FILLERS];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      return /\.(?:ts|astro)$/.test(entry.name) ? [path] : [];
    })
    .sort();
}

/** Script text of a source file. Only the frontmatter of an .astro file holds SQL. */
function scriptText(path: string): string {
  const text = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  if (!path.endsWith('.astro')) return text;
  return /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
}

function literalsIn(path: string): string[] {
  const file = ts.createSourceFile(path, scriptText(path), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const constants = new Map<string, ts.Expression>();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      constants.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);

  /** Best-effort constant text of an expression; null when it is only known at run time. */
  const constantText = (node: ts.Expression, filler: string, depth: number): string | null => {
    if (depth > 6) return null;
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isNumericLiteral(node)) return node.text;
    if (ts.isTemplateExpression(node)) return expand(node, filler, depth + 1);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
      return constantText(node.expression, filler, depth + 1);
    }
    if (ts.isConditionalExpression(node)) {
      return constantText(filler === '' ? node.whenFalse : node.whenTrue, filler, depth + 1);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = constantText(node.left, filler, depth + 1);
      const right = constantText(node.right, filler, depth + 1);
      return left === null && right === null ? null : `${left ?? filler}${right ?? filler}`;
    }
    const initializer = ts.isIdentifier(node) ? constants.get(node.text) : undefined;
    return initializer ? constantText(initializer, filler, depth + 1) : null;
  };

  const expand = (node: ts.TemplateExpression, filler: string, depth = 0): string => {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      out += constantText(span.expression, filler, depth)
        ?? (/\b(?:from|join|into|update)\s+$/i.test(out)
          ? 'group_events'
          : /\bin\s*\(\s*$/i.test(out) ? '?1, ?2, ?3' : filler);
      out += span.literal.text;
    }
    return out;
  };

  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) found.push(node.text);
    else if (ts.isTemplateExpression(node)) {
      for (const filler of FILLERS) found.push(expand(node, filler));
    } else if (ts.isBinaryExpression(node)) {
      for (const filler of FILLERS) {
        const text = constantText(node, filler, 0);
        if (text !== null) found.push(text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

export interface SqlCorpus {
  /** Every distinct SQL-looking text, including fragments that are not whole statements. */
  texts: string[];
  /** The subset of `texts` that begins like a complete statement. */
  statements: string[];
}

export function readSqlCorpus(root: string): SqlCorpus {
  const texts = [...new Set(sourceFiles(root).flatMap(literalsIn))].filter((text) => SQL_TEXT.test(text));
  return { texts, statements: texts.filter((text) => STATEMENT.test(text)) };
}
