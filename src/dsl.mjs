// 结构化表单语言前端。
//
// 语法（对应 fixtures/program.txt）：
//   record Name {
//     field: type;                 必选字段
//     field?: type;                可选字段
//     type := string | integer | literal("a" | "b" | ...)
//           | when path == "v" then type [else type]
//     require path == "v";         跨字段条件（到达该位置时必须成立）
//   } stop only after complete;
//
// 字符串字面量支持 \" \\ \n \t \uXXXX 等标准 JSON 转义。
// 解析结果是纯数据 AST，交由 grammar.mjs 编译为字节级文法。

import { DslError } from './errors.mjs';

const KEYWORDS = new Set([
  'record', 'stop', 'only', 'after', 'complete',
  'literal', 'string', 'integer', 'when', 'then', 'else', 'require',
]);

function tokenize(source) {
  const tokens = [];
  const lines = source.split('\n');
  let line = 1;
  let col = 1;
  let i = 0;

  const push = (type, value) => tokens.push({ type, value, line, col });

  while (i < source.length) {
    const ch = source[i];
    if (ch === '\n') { i++; line++; col = 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i++; col++; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    const startLine = line;
    const startCol = col;
    if (ch === '"') {
      let j = i + 1;
      let raw = '';
      while (j < source.length && source[j] !== '"') {
        if (source[j] === '\\') {
          raw += source[j];
          j++;
          if (j >= source.length) throw new DslError('字符串转义未闭合', startLine);
          raw += source[j];
          j++;
        } else if (source[j] === '\n') {
          throw new DslError('字符串不允许跨行', startLine);
        } else {
          raw += source[j];
          j++;
        }
      }
      if (j >= source.length) throw new DslError('字符串缺少闭合引号', startLine);
      let value;
      try {
        value = JSON.parse('"' + raw + '"');
      } catch {
        throw new DslError('字符串转义非法: ' + raw, startLine);
      }
      tokens.push({ type: 'string', value, line: startLine, col: startCol });
      col += j - i + 1;
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < source.length && /[A-Za-z0-9_]/.test(source[j])) j++;
      const word = source.slice(i, j);
      tokens.push({
        type: KEYWORDS.has(word) ? `kw-${word}` : 'ident',
        value: word,
        line: startLine,
        col: startCol,
      });
      col += j - i;
      i = j;
      continue;
    }
    const punct = ['{', '}', '(', ')', ';', ':', ',', '?', '|', '=='];
    const hit = punct.find(p => source.startsWith(p, i));
    if (hit) {
      tokens.push({ type: hit, value: hit, line: startLine, col: startCol });
      i += hit.length;
      col += hit.length;
      continue;
    }
    throw new DslError(`无法识别的字符 ${ch}`, startLine);
  }
  tokens.push({ type: 'eof', value: '', line, col });
  return tokens;
}

export function parseProgram(source) {
  const tokens = tokenize(source);
  let pos = 0;
  const peek = (offset = 0) => tokens[pos + offset];
  const eat = (type) => {
    const t = tokens[pos];
    if (t.type !== type) {
      throw new DslError(`期望 ${type}，实际得到 ${t.type === 'string' ? JSON.stringify(t.value) : t.value}`, t.line);
    }
    pos++;
    return t;
  };
  const match = (type) => {
    if (tokens[pos].type === type) { pos++; return true; }
    return false;
  };

  function parsePath() {
    const first = eat('ident');
    const path = [first.value];
    while (match('.')) path.push(eat('ident').value);
    return path;
  }

  function parseCondition() {
    // path == "literal"
    const path = parsePath();
    eat('==');
    const expected = eat('string').value;
    return { kind: 'condition', path, equals: expected };
  }

  function parseType() {
    const t = peek();
    if (t.type === 'string') throw new DslError('类型位置出现字符串字面量', t.line);
    if (t.type === 'kw-literal') {
      eat('kw-literal');
      eat('(');
      const values = [eat('string').value];
      while (match('|')) values.push(eat('string').value);
      eat(')');
      return { kind: 'literal', values };
    }
    if (t.type === 'kw-string' || t.type === 'kw-integer') {
      eat(t.type);
      return { kind: t.type === 'kw-string' ? 'string' : 'integer' };
    }
    if (t.type === 'kw-when') {
      eat('kw-when');
      const cond = parseCondition();
      eat('kw-then');
      const thenType = parseType();
      let elseType = { kind: 'empty' };
      if (match('kw-else')) elseType = parseType();
      return { kind: 'when', cond, thenType, elseType };
    }
    throw new DslError(`期望类型，实际得到 ${t.value}`, t.line);
  }

  function parseRecord() {
    eat('kw-record');
    const name = eat('ident').value;
    eat('{');
    const fields = [];
    const requires = [];
    while (peek().type !== '}') {
      if (peek().type === 'kw-require') {
        eat('kw-require');
        const cond = parseCondition();
        eat(';');
        requires.push(cond);
        continue;
      }
      const fieldTok = eat('ident');
      const optional = match('?');
      eat(':');
      const type = parseType();
      eat(';');
      fields.push({ name: fieldTok.value, optional, type, line: fieldTok.line });
    }
    eat('}');
    let stopPolicy = 'after-complete';
    if (match('kw-stop')) {
      eat('kw-only');
      eat('kw-after');
      eat('kw-complete');
      eat(';');
      stopPolicy = 'after-complete';
    }
    return { kind: 'record', name, fields, requires, stopPolicy };
  }

  const record = parseRecord();
  if (peek().type !== 'eof') throw new DslError('记录声明之后仍有多余记号', peek().line);
  return record;
}
