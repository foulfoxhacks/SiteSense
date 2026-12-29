/**
 * Minimal-diff edits of JavaScript and TypeScript source, shared by the source-level adapters
 * (Next.js, Nuxt, Astro). Files are parsed with the TypeScript compiler, never executed. An edit
 * replaces the characters of one literal, inserts one property, or appends one array element;
 * anything that is not a plain literal (a variable, a call, a template with substitutions, a spread)
 * is refused, because SiteSense cannot know what it evaluates to.
 */
import ts from "typescript";
import { AdapterError } from "./contract";

export function refuse(msg: string): never { throw new AdapterError(msg, "refused"); }

export function parseSource(file: string, text: string) {
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.(ts|mts|cts)$/.test(file) ? ts.ScriptKind.TS : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.JS;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
}

/** Number of syntax errors in a source text (0 = it parses). */
export function syntaxErrors(file: string, text: string): number {
  return ((parseSource(file, text) as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? []).length;
}

export const isExported = (n: ts.Node) => ts.canHaveModifiers(n) && (ts.getModifiers(n) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
export const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isSatisfiesExpression(e) || ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression(e) ? unwrap(e.expression) : e;
export const propName = (p: ts.ObjectLiteralElementLike) =>
  p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNoSubstitutionTemplateLiteral(p.name)) ? p.name.text : null;
export const strOf = (e: ts.Expression | undefined) => (e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : null);

export function quoteOf(text: string, node?: ts.Node, sf?: ts.SourceFile) {
  if (node && sf) return text[node.getStart(sf)] === "'" ? "'" : '"';
  return (text.match(/'/g)?.length ?? 0) > (text.match(/"/g)?.length ?? 0) ? "'" : '"';
}
export function jsString(v: string, q: string) {
  return q + v.replace(/\\/g, "\\\\").replace(q === "'" ? /'/g : /"/g, `\\${q}`).replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") + q;
}
export const keyText = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));

/** A JS literal for a JSON-like value, on one line. */
export function jsLiteral(v: unknown, q = '"'): string {
  if (typeof v === "string") return jsString(v, q);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (v === null) return "null";
  if (Array.isArray(v)) return `[${v.map((x) => jsLiteral(x, q)).join(", ")}]`;
  if (typeof v === "object") return `{ ${Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => `${keyText(k)}: ${jsLiteral(x, q)}`).join(", ")} }`;
  refuse("Value cannot be written as a literal.");
}

/** A JS literal laid out over several lines (objects and arrays with more than one entry). */
export function jsPretty(v: unknown, q = '"', indent = "  ", level = 0): string {
  const pad = indent.repeat(level + 1), end = indent.repeat(level);
  if (Array.isArray(v)) return v.length > 1 ? `[\n${v.map((x) => pad + jsPretty(x, q, indent, level + 1)).join(",\n")},\n${end}]` : jsLiteral(v, q);
  if (v && typeof v === "object") {
    const e = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    return e.length > 1 ? `{\n${e.map(([k, x]) => `${pad}${keyText(k)}: ${jsPretty(x, q, indent, level + 1)}`).join(",\n")},\n${end}}` : jsLiteral(v, q);
  }
  return jsLiteral(v, q);
}

export function nested(keys: string[], lit: string): string {
  return keys.length === 1 ? `${keyText(keys[0]!)}: ${lit}` : `${keyText(keys[0]!)}: { ${nested(keys.slice(1), lit)} }`;
}
export const splice = (s: string, a: number, b: number, ins: string) => s.slice(0, a) + ins + s.slice(b);

/** The value of a pure literal (strings, numbers, booleans, null, arrays and objects of those); undefined when it is not one. */
export function literalValue(e: ts.Expression): { value: unknown } | undefined {
  e = unwrap(e);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return { value: e.text };
  if (ts.isNumericLiteral(e)) return { value: Number(e.text) };
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) return { value: -Number(e.operand.text) };
  if (e.kind === ts.SyntaxKind.TrueKeyword) return { value: true };
  if (e.kind === ts.SyntaxKind.FalseKeyword) return { value: false };
  if (e.kind === ts.SyntaxKind.NullKeyword) return { value: null };
  if (ts.isArrayLiteralExpression(e)) {
    const out: unknown[] = [];
    for (const x of e.elements) { const v = ts.isSpreadElement(x) ? undefined : literalValue(x); if (!v) return undefined; out.push(v.value); }
    return { value: out };
  }
  if (ts.isObjectLiteralExpression(e)) {
    const out: Record<string, unknown> = {};
    for (const p of e.properties) {
      const k = propName(p);
      if (k === null || !ts.isPropertyAssignment(p)) return undefined;
      const v = literalValue(p.initializer);
      if (!v) return undefined;
      out[k] = v.value;
    }
    return { value: out };
  }
  return undefined;
}

/** Inserts one property text as the first property of an object literal, matching its layout. */
export function insertProp(text: string, sf: ts.SourceFile, obj: ts.ObjectLiteralExpression, prop: string) {
  if (!obj.properties.length) return splice(text, obj.getStart(sf), obj.getEnd(), `{ ${prop} }`);
  const first = obj.properties[0]!;
  const start = first.getStart(sf);
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const ws = text.slice(lineStart, start);
  return /^\s*$/.test(ws) && lineStart > obj.getStart(sf) ? splice(text, start, start, `${prop},\n${ws}`) : splice(text, start, start, `${prop}, `);
}

/** Appends one element to an array literal, matching its layout. */
export function appendElement(text: string, sf: ts.SourceFile, arr: ts.ArrayLiteralExpression, el: string) {
  const els = arr.elements;
  if (!els.length) return splice(text, arr.getStart(sf), arr.getEnd(), `[${el}]`);
  const last = els[els.length - 1]!;
  const first = els[0]!;
  const fs = first.getStart(sf);
  const lineStart = text.lastIndexOf("\n", fs - 1) + 1;
  const ws = text.slice(lineStart, fs);
  const end = last.getEnd();
  const comma = els.hasTrailingComma ? text.indexOf(",", end) + 1 : end;
  if (/^\s*$/.test(ws) && lineStart > arr.getStart(sf)) return splice(text, comma, comma, els.hasTrailingComma ? `\n${ws}${el},` : `,\n${ws}${el}`);
  return splice(text, comma, comma, els.hasTrailingComma ? ` ${el},` : `, ${el}`);
}

export interface SetPropOptions {
  /** What the change is called in refusals, e.g. "metadata.title". */
  label: string;
  /** True when the existing value already equals the new one. */
  same?: (e: ts.Expression) => boolean;
  /** Whether an existing value may be replaced (default: it is a pure literal). */
  replaceable?: (e: ts.Expression) => boolean;
}

/**
 * Sets `keys` (a path of property names) in an object literal to the literal text `lit`: replaces
 * an existing literal value, or inserts the missing properties. Refuses spreads, computed values,
 * shorthand properties and methods on the way.
 */
export function setProp(text: string, sf: ts.SourceFile, obj: ts.ObjectLiteralExpression, keys: string[], lit: string | ((existing?: ts.Expression) => string), o: SetPropOptions): string {
  const litFor = (e?: ts.Expression) => (typeof lit === "string" ? lit : lit(e));
  let cur = obj;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const last = i === keys.length - 1;
    const matches = cur.properties.filter((p) => propName(p) === k);
    if (matches.length > 1) refuse(`${o.label}: ${keys.slice(0, i + 1).join(".")} is set more than once; change it by hand.`);
    const prop = matches[0];
    if (!prop) {
      if (cur.properties.some((p) => ts.isSpreadAssignment(p))) refuse(`${o.label}: the object spreads another object, which may already set ${keys.slice(i).join(".")}; change it by hand.`);
      if (cur.properties.some((p) => p.name && ts.isComputedPropertyName(p.name))) refuse(`${o.label}: the object has computed keys; change it by hand.`);
      return insertProp(text, sf, cur, nested(keys.slice(i), litFor()));
    }
    if (!ts.isPropertyAssignment(prop)) refuse(`${o.label}: ${keys.slice(0, i + 1).join(".")} is not a plain property (a method, getter or shorthand); change it by hand.`);
    const init = unwrap(prop.initializer);
    if (last) {
      if (!(o.replaceable ?? ((e: ts.Expression) => !!literalValue(e)))(init)) refuse(`${o.label} is not a plain text value (it is computed in code or an object); change it by hand.`);
      if (o.same?.(init)) refuse("Nothing to change: the project already has this value.");
      return splice(text, init.getStart(sf), init.getEnd(), litFor(init));
    }
    if (!ts.isObjectLiteralExpression(init)) refuse(`${o.label}: ${keys.slice(0, i + 1).join(".")} is not an object literal; change it by hand.`);
    cur = init;
  }
  return text;
}

/** Reads a plain value at `keys`; undefined when absent, { dynamic: true } when not a literal. */
export function getProp(obj: ts.ObjectLiteralExpression, keys: string[]): { value: unknown } | { dynamic: true } | undefined {
  let cur: ts.Expression = obj;
  for (const k of keys) {
    if (!ts.isObjectLiteralExpression(cur)) return { dynamic: true };
    const p = cur.properties.find((x) => propName(x) === k);
    if (!p) return cur.properties.some((x) => ts.isSpreadAssignment(x)) ? { dynamic: true } : undefined;
    if (!ts.isPropertyAssignment(p)) return { dynamic: true };
    cur = unwrap(p.initializer);
  }
  return literalValue(cur) ?? { dynamic: true };
}

/** The single expression a function returns (no nested functions counted); null when there are several or none. */
export function singleReturn(fn: ts.SignatureDeclaration): ts.Expression | null {
  const body = (fn as ts.FunctionLikeDeclarationBase).body;
  if (!body) return null;
  if (!ts.isBlock(body)) return unwrap(body);
  const found: ts.ReturnStatement[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) found.push(n);
    ts.forEachChild(n, visit);
  };
  ts.forEachChild(body, visit);
  return found.length === 1 && found[0]!.expression ? unwrap(found[0]!.expression) : null;
}

/** Top-level `const name = <init>` in a file. */
export function topLevelConst(sf: ts.SourceFile, name: string): ts.Expression | null {
  for (const s of sf.statements) {
    if (!ts.isVariableStatement(s)) continue;
    for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return unwrap(d.initializer);
  }
  return null;
}

/** The function a file exports as default (function declaration, arrow, or a const it names). */
export function defaultExportFunction(sf: ts.SourceFile): ts.SignatureDeclaration | null {
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s) && isExported(s) && (ts.getModifiers(s) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) return s;
    if (ts.isExportAssignment(s) && !s.isExportEquals) {
      let e = unwrap(s.expression);
      if (ts.isIdentifier(e)) {
        const fd = sf.statements.find((x): x is ts.FunctionDeclaration => ts.isFunctionDeclaration(x) && x.name?.text === (e as ts.Identifier).text);
        if (fd) return fd;
        const c = topLevelConst(sf, e.text);
        if (!c) return null;
        e = c;
      }
      if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
    }
  }
  return null;
}

export interface ConfigObject { obj: ts.ObjectLiteralExpression; wrappedBy: string | null }

/**
 * The configuration object a config file exports: `export default {…}`, `module.exports = {…}`,
 * `export default defineConfig({…})` (for the names in `definers`), or a top-level const holding the
 * object that is exported directly or passed to one wrapper call (`withPlugin(config)`).
 */
export function configObject(sf: ts.SourceFile, definers: string[]): ConfigObject | { refuse: string } {
  let exported: ts.Expression | null = null;
  for (const s of sf.statements) {
    if (ts.isExportAssignment(s) && !s.isExportEquals) exported = unwrap(s.expression);
    if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const l = s.expression.left;
      if (ts.isPropertyAccessExpression(l) && ts.isIdentifier(l.expression) && l.expression.text === "module" && l.name.text === "exports") exported = unwrap(s.expression.right);
    }
  }
  if (!exported) return { refuse: "The configuration file has no default export SiteSense can read." };
  let wrappedBy: string | null = null;
  const callee = (c: ts.CallExpression) => (ts.isIdentifier(c.expression) ? c.expression.text : null);
  if (ts.isCallExpression(exported)) {
    const name = callee(exported);
    if (name && definers.includes(name) && exported.arguments.length === 1) exported = unwrap(exported.arguments[0]!);
    else if (name && exported.arguments.length >= 1 && ts.isIdentifier(unwrap(exported.arguments[0]!))) { wrappedBy = name; exported = unwrap(exported.arguments[0]!); }
    else return { refuse: "The configuration is built by a function call SiteSense cannot read; change it by hand." };
  }
  if (ts.isIdentifier(exported)) {
    const c = topLevelConst(sf, exported.text);
    if (!c) return { refuse: `The exported configuration ${exported.text} is not a top-level constant; change it by hand.` };
    exported = ts.isCallExpression(c) && callee(c) && definers.includes(callee(c)!) && c.arguments.length === 1 ? unwrap(c.arguments[0]!) : c;
  }
  if (!ts.isObjectLiteralExpression(exported)) return { refuse: "The configuration is computed (a function or a variable), not an object literal; change it by hand." };
  return { obj: exported, wrappedBy };
}
