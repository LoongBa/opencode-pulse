export class ExprError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExprError";
  }
}

export type ExprValue = string | number | boolean | null | undefined | ExprValue[];

export type ExprScope = Record<string, unknown>;

type Token =
  | { kind: "ident"; value: string }
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "op"; value: string }
  | { kind: "punct"; value: string }
  | { kind: "eof"; value: "" };

const KEYWORDS = new Set(["and", "or", "not", "in", "true", "false", "null"]);
const TWO_CHAR_OPS = new Set(["==", "!=", ">=", "<=", "&&", "||"]);

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === undefined) break;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let value = "";
      i += 1;
      let closed = false;
      while (i < src.length) {
        const c = src[i];
        if (c === "\\") {
          const next = src[i + 1];
          if (next === undefined) throw new ExprError("字符串以转义符结尾");
          value += next === "n" ? "\n" : next === "t" ? "\t" : next;
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      if (!closed) throw new ExprError("字符串缺少结束引号");
      tokens.push({ kind: "string", value });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let raw = "";
      while (i < src.length) {
        const c = src[i];
        if (c === undefined || !/[0-9.]/.test(c)) break;
        raw += c;
        i += 1;
      }
      const num = Number(raw);
      if (Number.isNaN(num)) throw new ExprError(`非法数字："${raw}"`);
      tokens.push({ kind: "number", value: num });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let raw = "";
      while (i < src.length) {
        const c = src[i];
        if (c === undefined || !/[A-Za-z0-9_$]/.test(c)) break;
        raw += c;
        i += 1;
      }
      tokens.push({ kind: "ident", value: raw });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    if ("=!<>".includes(ch)) {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if ("(),.[]".includes(ch)) {
      tokens.push({ kind: "punct", value: ch });
      i += 1;
      continue;
    }
    throw new ExprError(`无法识别的字符："${ch}"`);
  }
  tokens.push({ kind: "eof", value: "" });
  return tokens;
}

type Node =
  | { type: "literal"; value: ExprValue }
  | { type: "array"; elements: Node[] }
  | { type: "path"; parts: string[] }
  | { type: "not"; operand: Node }
  | { type: "binary"; op: string; left: Node; right: Node }
  | { type: "call"; object: string[]; method: string; args: Node[]; chain: string[] };

class Parser {
  private readonly tokens: Token[];
  private index = 0;

  constructor(src: string) {
    this.tokens = tokenize(src);
  }

  parse(): Node {
    const node = this.parseOr();
    const token = this.peek();
    if (token.kind !== "eof") throw new ExprError(`多余的输入："${token.value}"`);
    return node;
  }

  private peek(): Token {
    const token = this.tokens[this.index];
    if (!token) throw new ExprError("表达式意外结束");
    return token;
  }

  private next(): Token {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private matchIdent(name: string): boolean {
    const token = this.peek();
    if (token.kind === "ident" && token.value === name) {
      this.index += 1;
      return true;
    }
    return false;
  }

  private matchPunct(value: string): boolean {
    const token = this.peek();
    if (token.kind === "punct" && token.value === value) {
      this.index += 1;
      return true;
    }
    return false;
  }

  private parseOr(): Node {
    let node = this.parseAnd();
    while (this.matchIdent("or") || this.matchOp("||")) {
      node = { type: "binary", op: "or", left: node, right: this.parseAnd() };
    }
    return node;
  }

  private parseAnd(): Node {
    let node = this.parseUnary();
    while (this.matchIdent("and") || this.matchOp("&&")) {
      node = { type: "binary", op: "and", left: node, right: this.parseUnary() };
    }
    return node;
  }

  private matchOp(value: string): boolean {
    const token = this.peek();
    if (token.kind === "op" && token.value === value) {
      this.index += 1;
      return true;
    }
    return false;
  }

  private parseUnary(): Node {
    if (this.matchIdent("not") || this.matchOp("!")) {
      return { type: "not", operand: this.parseUnary() };
    }
    return this.parseComparison();
  }

  private parseComparison(): Node {
    const left = this.parsePrimary();
    const token = this.peek();
    if (token.kind === "op" && ["==", "!=", ">", "<", ">=", "<="].includes(token.value)) {
      this.index += 1;
      return { type: "binary", op: token.value, left, right: this.parsePrimary() };
    }
    if (this.matchIdent("in")) {
      return { type: "binary", op: "in", left, right: this.parsePrimary() };
    }
    return left;
  }

  private parsePrimary(): Node {
    const token = this.next();
    if (token.kind === "number") return { type: "literal", value: token.value };
    if (token.kind === "string") return { type: "literal", value: token.value };
    if (token.kind === "punct" && token.value === "(") {
      const node = this.parseOr();
      if (!this.matchPunct(")")) throw new ExprError("缺少右括号");
      return node;
    }
    if (token.kind === "punct" && token.value === "[") {
      const elements: Node[] = [];
      if (!this.matchPunct("]")) {
        do {
          elements.push(this.parseOr());
        } while (this.matchPunct(","));
        if (!this.matchPunct("]")) throw new ExprError("数组字面量缺少右括号");
      }
      return { type: "array", elements };
    }
    if (token.kind === "ident") {
      if (token.value === "true") return { type: "literal", value: true };
      if (token.value === "false") return { type: "literal", value: false };
      if (token.value === "null") return { type: "literal", value: null };
      if (KEYWORDS.has(token.value)) throw new ExprError(`关键字不能作为值："${token.value}"`);
      const parts = [token.value];
      let chain: string[] | null = null;
      let method: string | null = null;
      while (this.matchPunct(".")) {
        const nextToken = this.next();
        if (nextToken.kind !== "ident") throw new ExprError("属性名必须是标识符");
        if (this.peek().kind === "punct" && this.peek().value === "(") {
          method = nextToken.value;
          chain = [...parts];
          break;
        }
        parts.push(nextToken.value);
      }
      if (method !== null && chain !== null) {
        this.matchPunct("(");
        const args: Node[] = [];
        if (!this.matchPunct(")")) {
          do {
            args.push(this.parseOr());
          } while (this.matchPunct(","));
          if (!this.matchPunct(")")) throw new ExprError("方法调用缺少右括号");
        }
        return { type: "call", object: chain, method, args, chain: [...chain, method] };
      }
      if (this.peek().kind === "punct" && this.peek().value === "[") {
        this.index += 1;
        const indexNode = this.parseOr();
        if (!this.matchPunct("]")) throw new ExprError("索引缺少右括号");
        return { type: "call", object: parts, method: "[]", args: [indexNode], chain: parts };
      }
      return { type: "path", parts };
    }
    throw new ExprError(`意外的符号："${token.value}"`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolvePath(parts: string[], scope: ExprScope): ExprValue {
  let current: unknown = scope;
  for (const part of parts) {
    if (part === "__proto__" || part === "constructor" || part === "prototype") {
      throw new ExprError(`禁止访问属性："${part}"`);
    }
    if (!isRecord(current)) return undefined;
    current = current[part];
  }
  return current as ExprValue;
}

function toText(value: ExprValue): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map((item) => toText(item)).join(",");
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function toNumberOrNull(value: ExprValue): number | null {
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value))) return Number(value);
  return null;
}

export function truthy(value: ExprValue): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value !== "";
  return value.length > 0;
}

function looseEquals(left: ExprValue, right: ExprValue): boolean {
  const a = toNumberOrNull(left);
  const b = toNumberOrNull(right);
  if (a !== null && b !== null) return a === b;
  return toText(left) === toText(right);
}

function compare(op: string, left: ExprValue, right: ExprValue): boolean {
  if (op === "==") return looseEquals(left, right);
  if (op === "!=") return !looseEquals(left, right);
  if (op === "in") {
    if (!Array.isArray(right)) return toText(right).includes(toText(left));
    return right.some((item) => toText(item) === toText(left));
  }
  const a = toNumberOrNull(left);
  const b = toNumberOrNull(right);
  if (a === null || b === null) return false;
  if (op === ">") return a > b;
  if (op === "<") return a < b;
  if (op === ">=") return a >= b;
  if (op === "<=") return a <= b;
  throw new ExprError(`不支持的比较符："${op}"`);
}

function evalNode(node: Node, scope: ExprScope): ExprValue {
  switch (node.type) {
    case "literal":
      return node.value;
    case "array":
      return node.elements.map((element) => evalNode(element, scope));
    case "path":
      return resolvePath(node.parts, scope);
    case "not":
      return !truthy(evalNode(node.operand, scope));
    case "binary": {
      if (node.op === "and") {
        const left = evalNode(node.left, scope);
        return truthy(left) ? truthy(evalNode(node.right, scope)) : false;
      }
      if (node.op === "or") {
        const left = evalNode(node.left, scope);
        return truthy(left) ? true : truthy(evalNode(node.right, scope));
      }
      return compare(node.op, evalNode(node.left, scope), evalNode(node.right, scope));
    }
    case "call": {
      const target = resolvePath(node.object, scope);
      if (node.method === "[]") {
        const indexValue = toNumberOrNull(evalNode(node.args[0] ?? { type: "literal", value: null }, scope));
        if (indexValue === null) return undefined;
        if (Array.isArray(target)) return target[indexValue];
        if (typeof target === "string") return target[indexValue] ?? "";
        return undefined;
      }
      return callMethod(target, node.method, node.args.map((arg) => evalNode(arg, scope)));
    }
    default:
      return undefined;
  }
}

function callMethod(target: ExprValue, method: string, args: ExprValue[]): ExprValue {
  const text = toText(target);
  const arg = args[0];
  switch (method) {
    case "contains":
    case "includes":
      if (Array.isArray(target)) return target.some((item) => toText(item) === toText(arg));
      return text.includes(toText(arg));
    case "startsWith":
      return text.startsWith(toText(arg));
    case "endsWith":
      return text.endsWith(toText(arg));
    case "lower":
      return text.toLowerCase();
    case "upper":
      return text.toUpperCase();
    case "trim":
      return text.trim();
    case "length":
      if (Array.isArray(target)) return target.length;
      return text.length;
    default:
      throw new ExprError(`不支持的方法："${method}"`);
  }
}

const cache = new Map<string, Node>();

function compile(src: string): Node {
  const cached = cache.get(src);
  if (cached) return cached;
  const parsed = new Parser(src).parse();
  cache.set(src, parsed);
  return parsed;
}

export function assertValidExpression(src: string): void {
  compile(src);
}

export function evaluate(src: string, scope: ExprScope): ExprValue {
  return evalNode(compile(src), scope);
}

export function evaluateCondition(src: string, scope: ExprScope): boolean {
  if (src.trim() === "") return true;
  return truthy(evaluate(src, scope));
}

export function mentionsNamespace(src: string, namespace: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9_$])${namespace}\\s*\\.`).test(src);
}
