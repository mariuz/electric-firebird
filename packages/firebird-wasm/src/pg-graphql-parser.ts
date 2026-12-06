/**
 * pg-graphql-parser.ts – Zero-dependency recursive-descent GraphQL document
 * parser for `pg_graphql` (`M38 Item 5`).
 */

export interface GqlFieldNode {
  readonly alias: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly directives: string[];
  readonly selections: GqlFieldNode[];
}

export interface GqlOperationNode {
  readonly kind: 'query' | 'mutation' | 'subscription';
  readonly directives: string[];
  readonly selections: GqlFieldNode[];
}

export function parseGraphqlDocument(
  source: string,
  variables: Readonly<Record<string, unknown>> = {},
): GqlOperationNode {
  let pos = 0;
  const len = source.length;

  const skipWsAndComments = (): void => {
    while (pos < len) {
      const ch = source[pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ',') {
        pos += 1;
      } else if (ch === '#') {
        while (pos < len && source[pos] !== '\n') pos += 1;
      } else {
        break;
      }
    }
  };

  const readName = (): string => {
    skipWsAndComments();
    const start = pos;
    while (pos < len && /[A-Za-z0-9_]/.test(source[pos]!)) pos += 1;
    if (pos === start) {
      throw new Error(`Expected GraphQL name at offset ${pos} near "${source.slice(pos, pos + 20)}"`);
    }
    return source.slice(start, pos);
  };

  const expectChar = (expected: string): void => {
    skipWsAndComments();
    if (source[pos] !== expected) {
      throw new Error(`Expected '${expected}' at offset ${pos}, got '${source[pos] ?? 'EOF'}'`);
    }
    pos += 1;
  };

  const parseValue = (): unknown => {
    skipWsAndComments();
    const ch = source[pos];
    if (!ch) throw new Error('Unexpected EOF while parsing GraphQL value');

    if (ch === '$') {
      pos += 1;
      const varName = readName();
      return variables[varName];
    }
    if (ch === '"') {
      pos += 1;
      let out = '';
      while (pos < len && source[pos] !== '"') {
        if (source[pos] === '\\' && pos + 1 < len) {
          pos += 1;
          const esc = source[pos]!;
          out += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
        } else {
          out += source[pos]!;
        }
        pos += 1;
      }
      expectChar('"');
      return out;
    }
    if (ch === '[') {
      pos += 1;
      const arr: unknown[] = [];
      skipWsAndComments();
      while (pos < len && source[pos] !== ']') {
        arr.push(parseValue());
        skipWsAndComments();
      }
      expectChar(']');
      return arr;
    }
    if (ch === '{') {
      pos += 1;
      const obj: Record<string, unknown> = {};
      skipWsAndComments();
      while (pos < len && source[pos] !== '}') {
        const k = readName();
        expectChar(':');
        obj[k] = parseValue();
        skipWsAndComments();
      }
      expectChar('}');
      return obj;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = pos;
      if (source[pos] === '-') pos += 1;
      while (pos < len && /[0-9.]/.test(source[pos]!)) pos += 1;
      const numStr = source.slice(start, pos);
      return numStr.includes('.') ? Number.parseFloat(numStr) : Number.parseInt(numStr, 10);
    }

    const word = readName();
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return word;
  };

  const parseArgs = (): Record<string, unknown> => {
    skipWsAndComments();
    if (source[pos] !== '(') return {};
    pos += 1;
    const args: Record<string, unknown> = {};
    skipWsAndComments();
    while (pos < len && source[pos] !== ')') {
      const k = readName();
      expectChar(':');
      args[k] = parseValue();
      skipWsAndComments();
    }
    expectChar(')');
    return args;
  };

  const parseDirectives = (): string[] => {
    const dirs: string[] = [];
    skipWsAndComments();
    while (pos < len && source[pos] === '@') {
      pos += 1;
      dirs.push(readName());
      if (source[pos] === '(') {
        parseArgs();
      }
      skipWsAndComments();
    }
    return dirs;
  };

  const parseSelectionSet = (): GqlFieldNode[] => {
    skipWsAndComments();
    if (source[pos] !== '{') return [];
    pos += 1;
    const fields: GqlFieldNode[] = [];
    skipWsAndComments();
    while (pos < len && source[pos] !== '}') {
      const first = readName();
      skipWsAndComments();
      const alias = first;
      let name = first;
      if (source[pos] === ':') {
        pos += 1;
        name = readName();
      }
      const args = parseArgs();
      const directives = parseDirectives();
      const selections = parseSelectionSet();
      fields.push({ alias, name, args, directives, selections });
      skipWsAndComments();
    }
    expectChar('}');
    return fields;
  };

  skipWsAndComments();
  let kind: 'query' | 'mutation' | 'subscription' = 'query';
  let opDirectives: string[] = [];

  if (source[pos] !== '{') {
    const kw = readName();
    if (kw === 'query' || kw === 'mutation' || kw === 'subscription') {
      kind = kw;
    }
    skipWsAndComments();
    if (pos < len && /[A-Za-z_]/.test(source[pos]!)) {
      readName();
    }
    skipWsAndComments();
    if (source[pos] === '(') {
      let depth = 1;
      pos += 1;
      while (pos < len && depth > 0) {
        if (source[pos] === '(') depth += 1;
        else if (source[pos] === ')') depth -= 1;
        pos += 1;
      }
    }
    opDirectives = parseDirectives();
  }

  const selections = parseSelectionSet();
  return { kind, directives: opDirectives, selections };
}
