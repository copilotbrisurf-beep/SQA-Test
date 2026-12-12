import crypto from 'node:crypto';

export const RULE_SET_VERSION = 'sop-classifier-v14';

export type SopGroupKey =
  | 'group-backup'
  | 'group-query'
  | 'group-sp'
  | 'group-index'
  | 'group-rb-sp'
  | 'group-rb-index';

export interface SopGroupMeta {
  key: SopGroupKey;
  title: string;
  subtitle: string;
  order: number;
}

type SopPhase = 'pra_deployment' | 'app_deployment' | 'rollback' | 'unknown';

export const SOP_GROUP_DEFINITIONS: Record<SopGroupKey, SopGroupMeta> = {
  'group-backup': {
    key: 'group-backup',
    title: 'SOP Backup Database & Store Procedure',
    subtitle: 'Backup Data, Backup Table, dan Backup Store Procedure sebelum menjalankan Deployment Query Database',
    order: 1,
  },
  'group-query': {
    key: 'group-query',
    title: 'Deployment Query Database',
    subtitle: 'Create Table, Alter Table, Drop Table, Insert Data, Update Data, Delete Data, Merge Data • Dikelompokkan berdasarkan IP Server',
    order: 2,
  },
  'group-sp': {
    key: 'group-sp',
    title: 'Deployment Store Procedure',
    subtitle: 'Create SP, Alter SP, Execute SP, Drop SP',
    order: 3,
  },
  'group-index': {
    key: 'group-index',
    title: 'Deployment Index',
    subtitle: 'Create Index, Alter Index, Drop Index',
    order: 4,
  },
  'group-rb-sp': {
    key: 'group-rb-sp',
    title: 'Rollback Query & Store Procedure',
    subtitle: 'Pemulihan query dan Store Procedure ke versi pra-deployment',
    order: 5,
  },
  'group-rb-index': {
    key: 'group-rb-index',
    title: 'Rollback Index',
    subtitle: 'Penghapusan atau pemulihan Index saat rollback',
    order: 6,
  },
};

export interface SopItem {
  id: string;
  ordinal: number;
  group_key: SopGroupKey;
  group_stage: 'backup' | 'development' | 'rollback';
  source_phase: 'pra_deployment' | 'rollback' | null;
  ip_address: string;
  context_id: string | null;
  context_type: 'Table' | 'Data' | 'Stored Procedure' | 'Index' | 'Backup' | null;
  database: string;
  object_name: string;
  object_names?: string[];
  object_list_type?: 'ordered' | 'unordered' | null;
  category: string;
  script_execute: string;
  script_check: string;
  heading: string | null;
  sql_sha256: string;
}

const STAGE_KEYWORDS: Record<'rollback' | 'backup' | 'development', string[]> = {
  rollback: ['rollback', 'revert', 'undo', 'pemulihan', 'kembali'],
  backup: ['backup', 'cadangan', 'snapshot', 'restore point'],
  development: ['development', 'deploy', 'deployment', 'migration', 'pengembangan', 'implementasi', 'penerapan'],
};

const DOLLAR_TAG = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/;
const LEADING_COMMENTS = /^(?:(?:\s+)|(?:--[^\n]*(?:\n|$))|(?:\/\*[\s\S]*?\*\/))*/;
const QUERY_START = /^\s*(SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|CALL|DO|COPY|GRANT|REVOKE|COMMENT|BEGIN|COMMIT|ROLLBACK|EXPLAIN|VACUUM|ANALYZE|EXEC|EXECUTE|USE|SET|DECLARE|IF|PRINT|BACKUP|RESTORE|DBCC|RAISERROR|THROW)\b/i;
const QUERY_TYPE = /\b(SELECT|WITH|INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|CALL|DO|COPY|GRANT|REVOKE|COMMENT|BEGIN|COMMIT|ROLLBACK|EXPLAIN|VACUUM|ANALYZE|EXEC|EXECUTE|USE)\b/i;

function stripSqlComments(sql: string): string {
  let out = '';
  let index = 0;
  let quote: string | null = null;
  let bracketIdentifier = false;
  let dollarTag: string | null = null;
  let blockDepth = 0;

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1] || '';

    if (blockDepth > 0) {
      if (char === '/' && next === '*') {
        blockDepth += 1;
        out += '  ';
        index += 2;
      } else if (char === '*' && next === '/') {
        blockDepth -= 1;
        out += '  ';
        index += 2;
      } else {
        out += char === '\n' || char === '\r' ? char : ' ';
        index += 1;
      }
      continue;
    }

    if (dollarTag) {
      if (sql.startsWith(dollarTag, index)) {
        out += dollarTag;
        index += dollarTag.length;
        dollarTag = null;
      } else {
        out += char;
        index += 1;
      }
      continue;
    }

    if (quote) {
      out += char;
      if (char === '\\' && index + 1 < sql.length) {
        out += next;
        index += 2;
        continue;
      }
      if (char === quote) {
        if (next === quote) {
          out += next;
          index += 2;
          continue;
        }
        quote = null;
      }
      index += 1;
      continue;
    }

    if (bracketIdentifier) {
      out += char;
      if (char === ']' && next === ']') {
        out += next;
        index += 2;
      } else if (char === ']') {
        bracketIdentifier = false;
        index += 1;
      } else {
        index += 1;
      }
      continue;
    }

    if (char === '-' && next === '-') {
      while (index < sql.length && sql[index] !== '\n') {
        out += sql[index] === '\r' ? '\r' : ' ';
        index += 1;
      }
      continue;
    }

    if (char === '/' && next === '*') {
      blockDepth = 1;
      out += '  ';
      index += 2;
      continue;
    }

    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      out += char;
      index += 1;
      continue;
    }

    if (char === '[') {
      bracketIdentifier = true;
      out += char;
      index += 1;
      continue;
    }

    if (char === '$') {
      const m = DOLLAR_TAG.exec(sql.slice(index));
      if (m) {
        dollarTag = m[0];
        out += dollarTag;
        index += dollarTag.length;
        continue;
      }
    }

    out += char;
    index += 1;
  }

  return out;
}

function stripSqlPreambles(sql: string): string {
  let cleaned = sql.trimStart();
  while (cleaned) {
    const withoutComments = cleaned.replace(LEADING_COMMENTS, '').trimStart();
    if (withoutComments !== cleaned) {
      cleaned = withoutComments;
      continue;
    }
    const withoutGo = cleaned.replace(/^GO[ \t]*(?:;[ \t]*)?(?:\r?\n|$)/i, '').trimStart();
    if (withoutGo !== cleaned) {
      cleaned = withoutGo;
      continue;
    }
    const withoutUse = cleaned
      .replace(/^USE\s+(?:\[[^\]]+\]|"[^"]+"|[A-Za-z0-9_$#-]+)\s*;?[ \t]*(?:\r?\n|$)?/i, '')
      .trimStart();
    if (withoutUse !== cleaned) {
      cleaned = withoutUse;
      continue;
    }
    const withoutSet = cleaned
      .replace(/^SET\s+[A-Za-z_][A-Za-z0-9_$#]*\s+(?:ON|OFF)\s*;?[ \t]*(?:\r?\n|$)?/i, '')
      .trimStart();
    if (withoutSet !== cleaned) {
      cleaned = withoutSet;
      continue;
    }
    break;
  }
  return cleaned;
}

function extractLeadingComments(sql: string): string {
  const comments: string[] = [];
  let rest = sql.trimStart();
  while (rest) {
    const commentMatch = LEADING_COMMENTS.exec(rest);
    if (commentMatch && commentMatch[0].trim()) {
      comments.push(commentMatch[0]);
      rest = rest.slice(commentMatch[0].length).trimStart();
      continue;
    }
    const goMatch = /^GO[ \t]*(?:;[ \t]*)?(?:\r?\n|$)/i.exec(rest);
    if (goMatch) {
      rest = rest.slice(goMatch[0].length).trimStart();
      continue;
    }
    const useMatch = /^USE\s+(?:\[[^\]]+\]|"[^"]+"|[A-Za-z0-9_$#-]+)\s*;?[ \t]*(?:\r?\n|$)?/i.exec(rest);
    if (useMatch) {
      rest = rest.slice(useMatch[0].length).trimStart();
      continue;
    }
    const setMatch = /^SET\s+[A-Za-z_][A-Za-z0-9_$#]*\s+(?:ON|OFF)\s*;?[ \t]*(?:\r?\n|$)?/i.exec(rest);
    if (setMatch) {
      rest = rest.slice(setMatch[0].length).trimStart();
      continue;
    }
    break;
  }
  return comments.join('\n');
}

function startsWithSqlCommand(sql: string): boolean {
  let cleaned = stripLeadingSourceCaption(sql).trimStart();
  while (cleaned) {
    const withoutComments = cleaned.replace(LEADING_COMMENTS, '').trimStart();
    if (withoutComments !== cleaned) {
      cleaned = withoutComments;
      continue;
    }

    const withoutBatchSeparator = cleaned
      .replace(/^GO[ \t]*(?:;[ \t]*)?(?:\r?\n|$)/i, '')
      .trimStart();
    if (withoutBatchSeparator !== cleaned) {
      cleaned = withoutBatchSeparator;
      continue;
    }
    break;
  }
  return QUERY_START.test(cleaned);
}

function normalizeSqlPreamble(sql: string): string | null {
  const cleaned = sql
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\r\n]/g, ' '))
    .replace(/--[^\r\n]*/g, (comment) => comment.replace(/[^\r\n]/g, ' '));
  const sourceLines = sql.split(/\r?\n/);
  const cleanLines = cleaned.split(/\r?\n/);
  const preambleLines: string[] = [];
  let hasDirective = false;

  for (let i = 0; i < cleanLines.length; i += 1) {
    const line = cleanLines[i].trim();
    const sourceLine = sourceLines[i]?.trim() || '';
    if (!line) {
      if (sourceLine && (/^\/\*|\*\/$|^\*/.test(sourceLine) || /^--/.test(sourceLine))) {
        preambleLines.push(sourceLines[i].trimEnd());
      }
      continue;
    }
    if (/^GO(?:\s*;)?$/i.test(line)) {
      preambleLines.push(sourceLine);
      continue;
    }
    if (/^USE\s+(?:\[[^\]]+\]|"[^"]+"|[A-Za-z0-9_$#-]+)\s*;?$/i.test(line)) {
      hasDirective = true;
      preambleLines.push(sourceLine);
      continue;
    }
    if (/^SET\s+[A-Za-z_][A-Za-z0-9_$#]*\s+(?:ON|OFF)\s*;?$/i.test(line)) {
      hasDirective = true;
      preambleLines.push(sourceLine);
      continue;
    }
    if (startsWithSqlCommand(line)) return null;
  }

  if (!hasDirective) return null;
  return preambleLines
    .join('\n')
    .replace(/^\s*GO[ \t]*(?:;[ \t]*)?(?:\r?\n|$)/i, '')
    .replace(/(?:\r?\n)[ \t]*GO[ \t]*$/i, '')
    .trim();
}

function isSqlPreamble(sql: string): boolean {
  return normalizeSqlPreamble(sql) !== null;
}

function joinSqlPreamble(preamble: string[], query: string, batchesSeparatedByGo: boolean): string {
  const prefix = preamble.join(batchesSeparatedByGo ? '\nGO\n' : '\n').trimEnd();
  let queryText = query.trimStart();
  const prefixHasGo = /(?:^|\r?\n)[ \t]*GO[ \t]*$/i.test(prefix);
  const queryHasGo = /^\s*GO[ \t]*(?:;[ \t]*)?(?:\r?\n|$)/i.test(queryText);
  if (prefixHasGo && queryHasGo) {
    queryText = queryText.replace(/^\s*GO[ \t]*(?:;[ \t]*)?(?:\r?\n|$)/i, '');
  }
  const separator = prefixHasGo || queryHasGo ? '\n' : batchesSeparatedByGo ? '\nGO\n' : '\n';
  return `${prefix}${separator}${queryText}`;
}

function mergeSqlPreambleStatements(statements: string[], batchesSeparatedByGo: boolean): string[] {
  const merged: string[] = [];
  let preamble: string[] = [];

  for (const statement of statements) {
    const normalizedPreamble = normalizeSqlPreamble(statement);
    if (normalizedPreamble) {
      preamble.push(normalizedPreamble);
      continue;
    }
    if (preamble.length) {
      merged.push(joinSqlPreamble(preamble, statement, batchesSeparatedByGo));
      preamble = [];
    } else {
      merged.push(statement.replace(/^\s*GO[ \t]*(?:;[ \t]*)?(?:\r?\n|$)/i, '').trimStart());
    }
  }

  merged.push(...preamble);
  return merged;
}

function mergeSqlPreambleEntries<T extends { text: string }>(entries: T[], batchesSeparatedByGo = true): T[] {
  const merged: T[] = [];
  let preamble: T[] = [];

  for (const entry of entries) {
    const normalizedPreamble = normalizeSqlPreamble(entry.text);
    if (normalizedPreamble) {
      preamble.push({ ...entry, text: normalizedPreamble });
      continue;
    }

    if (preamble.length) {
      merged.push({
        ...entry,
        text: joinSqlPreamble(preamble.map((part) => part.text), entry.text, batchesSeparatedByGo),
      });
      preamble = [];
    } else {
      merged.push({ ...entry, text: entry.text.replace(/^\s*GO[ \t]*(?:;[ \t]*)?(?:\r?\n|$)/i, '').trimStart() });
    }
  }

  merged.push(...preamble);
  return merged;
}

function phaseFromHeading(heading: string): SopPhase | null {
  if (/\bPRA[\s-]+DEPLOYMENT\b/i.test(heading)) return 'pra_deployment';
  if (/\bROLLBACK\b/i.test(heading)) return 'rollback';
  if (/^\s*(?:[A-Z]\.\s*)?DEPLOYMENT\b/i.test(heading)) return 'app_deployment';
  return null;
}

function extractObjectHint(text: string): string | null {
  const match = /\((table|stored\s*procedure|sp|index|dml|data|config|backup)\)/i.exec(text);
  if (!match) return null;
  const hint = match[1].toLowerCase().replace(/\s+/g, ' ');
  if (hint === 'stored procedure') return 'Stored Procedure';
  return hint.toUpperCase() === 'SP' ? 'SP' : `${hint[0].toUpperCase()}${hint.slice(1)}`;
}

function normalizeSopContextType(hint: string | null): SopItem['context_type'] {
  const normalized = String(hint || '').trim().toLowerCase();
  if (normalized === 'table') return 'Table';
  if (normalized === 'data' || normalized === 'dml' || normalized === 'config') return 'Data';
  if (normalized === 'stored procedure' || normalized === 'sp') return 'Stored Procedure';
  if (normalized === 'index') return 'Index';
  if (normalized === 'backup') return 'Backup';
  return null;
}

function stripLeadingSourceCaption(sql: string): string {
  const lines = sql.split(/\r?\n/);
  let commentStart = -1;
  let blockCommentDepth = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    let visibleLine = '';
    let cursor = 0;

    while (cursor < line.length) {
      const current = line[cursor];
      const next = line[cursor + 1];
      if (blockCommentDepth > 0) {
        if (current === '/' && next === '*') {
          blockCommentDepth += 1;
          cursor += 2;
        } else if (current === '*' && next === '/') {
          blockCommentDepth -= 1;
          cursor += 2;
        } else {
          cursor += 1;
        }
      } else if (current === '/' && next === '*') {
        blockCommentDepth = 1;
        if (commentStart < 0) commentStart = index;
        cursor += 2;
      } else if (current === '-' && next === '-') {
        if (commentStart < 0) commentStart = index;
        break;
      } else {
        visibleLine += current;
        cursor += 1;
      }
    }

    const trimmedVisibleLine = visibleLine.trim();
    if (!trimmedVisibleLine || /^GO(?:\s*;)?$/i.test(trimmedVisibleLine)) continue;
    if (QUERY_START.test(trimmedVisibleLine)) {
      return lines.slice(commentStart >= 0 ? commentStart : index).join('\n').trimStart();
    }
    commentStart = -1;
  }

  return sql.trim();
}

export interface CodeBlock {
  index: number;
  text: string;
  heading: string | null;
  phase?: SopPhase;
  ip_address?: string | null;
  object_hint?: string | null;
  context_id?: string | null;
}

export interface ParsedStatement {
  id: string;
  ordinal: number;
  group: string;
  query_type: string;
  kind: string;
  sql: string;
  sql_preview: string;
  sql_truncated: boolean;
  review_required: boolean;
  sql_sha256: string;
  source_kind: string;
  source_id: string;
  source_version: number | null;
  block_index: number;
  heading: string | null;
  review_reason: string | null;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCodePoint(Number.parseInt(code, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function escapeHtmlBasic(input: string): string {
  return input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseAttrs(attrString: string): Record<string, string> {
  const map: Record<string, string> = {};
  const attrRegex = /([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrString)) !== null) {
    const key = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? '';
    map[key] = decodeHtmlEntities(val);
  }
  return map;
}

export function extractCodeBlocks(storageBody: string): CodeBlock[] {
  const normalized = storageBody.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, inner: string) =>
    escapeHtmlBasic(inner),
  );

  const blocks: CodeBlock[] = [];
  let headingParts: string[] | null = null;
  let lastHeading: string | null = null;
  let captureTag: string | null = null;
  let captureStack: string[] = [];
  let captureParts: string[] = [];
  let captureHeading: string | null = null;
  let capturePhase: CodeBlock['phase'] = 'unknown';
  let captureIp: string | null = null;
  let captureObjectHint: string | null = null;
  let captureContextId: string | null = null;
  let headingTag: string | null = null;
  let paragraphParts: string[] | null = null;
  let currentPhase: SopPhase = 'unknown';
  let currentIp: string | null = null;
  let currentObjectHint: string | null = null;
  let contextCounter = 0;
  let currentContextId: string | null = null;
  let expandContentDepth = 0;
  const outsideStack: Array<{ tag: string; isExpandContent: boolean }> = [];

  const tokenRegex = /<\/?([A-Za-z][A-Za-z0-9_:-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(normalized)) !== null) {
    if (match[4] !== undefined) {
      const text = decodeHtmlEntities(match[4]);
      if (captureTag) {
        captureParts.push(text);
      } else if (headingParts !== null) {
        headingParts.push(text);
      } else if (paragraphParts !== null) {
        paragraphParts.push(text);
      }
      continue;
    }

    const fullTag = match[0];
    const isClosing = fullTag.startsWith('</');
    const isSelfClosing = match[3] === '/';
    const tag = match[1].toLowerCase();
    const attrs = parseAttrs(match[2] || '');

    if (isClosing) {
      if (captureTag) {
        for (let i = captureStack.length - 1; i >= 0; i -= 1) {
          if (captureStack[i] === tag) {
            captureStack = captureStack.slice(0, i);
            break;
          }
        }
        if (captureStack.length === 0) {
          const value = captureParts.join('').trim();
          if (value) {
            blocks.push({
              index: blocks.length + 1,
              text: value,
              heading: captureHeading,
              phase: capturePhase,
              ip_address: captureIp,
              object_hint: captureObjectHint,
              context_id: captureContextId,
            });
          }
          captureTag = null;
          captureParts = [];
          captureHeading = null;
          captureContextId = null;
        }
        continue;
      }
      if (tag === headingTag && headingParts !== null) {
        const heading = headingParts.join('').trim().replace(/\s+/g, ' ');
        if (heading) {
          lastHeading = heading.slice(0, 300);
          if (tag === 'h2' || tag === 'h3') {
            currentPhase = phaseFromHeading(heading) || currentPhase;
          }
        }
        headingParts = null;
        headingTag = null;
      }
      if (tag === 'p' && paragraphParts !== null) {
        const paragraph = paragraphParts.join('').replace(/\s+/g, ' ').trim();
        const insideTable = outsideStack.some((entry) => entry.tag === 'table');
        if (!insideTable && paragraph) {
          currentPhase = phaseFromHeading(paragraph) || currentPhase;
          const ip = extractIpFromText(paragraph);
          const hint = extractObjectHint(paragraph);
          if (ip || hint) {
            currentIp = ip || currentIp;
            currentObjectHint = hint || 'MIXED';
            contextCounter += 1;
            currentContextId = `context-${contextCounter}`;
          }
        }
        paragraphParts = null;
      }
      for (let i = outsideStack.length - 1; i >= 0; i -= 1) {
        if (outsideStack[i].tag === tag) {
          for (let j = outsideStack.length - 1; j >= i; j -= 1) {
            if (outsideStack[j].isExpandContent) expandContentDepth -= 1;
          }
          outsideStack.length = i;
          break;
        }
      }
      continue;
    }

    if (isSelfClosing) {
      if (captureTag && (tag === 'br' || tag === 'hr')) {
        captureParts.push('\n');
      }
      continue;
    }

    if (captureTag) {
      if (tag === 'br' || tag === 'hr') {
        captureParts.push('\n');
      } else if (!['img', 'meta', 'link', 'input'].includes(tag)) {
        captureStack.push(tag);
      }
      continue;
    }

    if (/^h[1-6]$/.test(tag)) {
      headingParts = [];
      headingTag = tag;
      outsideStack.push({ tag, isExpandContent: false });
      continue;
    }

    if (tag === 'p') {
      paragraphParts = [];
      outsideStack.push({ tag, isExpandContent: false });
      continue;
    }

    const classes = (attrs.class || '').toLowerCase();
    const language = `${attrs['data-language'] || ''} ${attrs.language || ''} ${classes}`.toLowerCase();
    const insideTable = outsideStack.some((entry) => entry.tag === 'table');
    const insideExpandContent = expandContentDepth > 0;
    const isBlock =
      tag === 'ac:plain-text-body' ||
      (tag === 'pre' && (insideExpandContent || insideTable)) ||
      (tag === 'code' && (language.includes('sql') || insideExpandContent));
    if (isBlock) {
      captureTag = tag;
      captureStack = [tag];
      captureParts = [];
      captureHeading = lastHeading;
      capturePhase = currentPhase;
      captureIp = currentIp;
      captureObjectHint = currentObjectHint;
      captureContextId = currentContextId;
      continue;
    }
    const isExpandContent = tag === 'div' && /(?:^|\s)expand-content(?:\s|$)/.test(classes);
    outsideStack.push({ tag, isExpandContent });
    if (isExpandContent) expandContentDepth += 1;
  }

  return blocks;
}

export function splitSqlStatements(source: string): { statements: string[]; warnings: string[] } {
  source = stripLeadingSourceCaption(source);
  const statements: string[] = [];
  const warnings: string[] = [];
  let start = 0;
  let index = 0;
  let quote: string | null = null;
  let dollarTag: string | null = null;
  let lineComment = false;
  let blockDepth = 0;

  while (index < source.length) {
    const char = source[index];
    const nextChar = index + 1 < source.length ? source[index + 1] : '';

    if (lineComment) {
      if (char === '\n') {
        lineComment = false;
      }
      index += 1;
      continue;
    }
    if (blockDepth > 0) {
      if (char === '/' && nextChar === '*') {
        blockDepth += 1;
        index += 2;
      } else if (char === '*' && nextChar === '/') {
        blockDepth -= 1;
        index += 2;
      } else {
        index += 1;
      }
      continue;
    }
    if (dollarTag) {
      if (source.startsWith(dollarTag, index)) {
        index += dollarTag.length;
        dollarTag = null;
      } else {
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (char === '\\' && index + 1 < source.length) {
        index += 2;
        continue;
      }
      if (char === quote) {
        if (nextChar === quote) {
          index += 2;
          continue;
        }
        quote = null;
      }
      index += 1;
      continue;
    }
    if (char === '-' && nextChar === '-') {
      lineComment = true;
      index += 2;
      continue;
    }
    if (char === '/' && nextChar === '*') {
      blockDepth = 1;
      index += 2;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      index += 1;
      continue;
    }
    if (char === '$') {
      const m = DOLLAR_TAG.exec(source.slice(index));
      if (m) {
        dollarTag = m[0];
        index += dollarTag.length;
        continue;
      }
    }
    if (char === ';') {
      const stmt = source.slice(start, index + 1).trim();
      if (stmt) {
        statements.push(stmt);
      }
      start = index + 1;
    }
    index += 1;
  }

  const tail = source.slice(start).trim();
  if (tail) {
    statements.push(tail);
  }
  if (quote) {
    warnings.push('Unclosed quoted value or identifier; statement requires manual review.');
  }
  if (dollarTag) {
    warnings.push('Unclosed PostgreSQL dollar-quoted body; statement requires manual review.');
  }
  if (blockDepth > 0) {
    warnings.push('Unclosed block comment; statement requires manual review.');
  }
  const hasProcedureDefinition =
    /\b(?:CREATE|ALTER)(?:\s+OR\s+ALTER)?\s+(?:PROC|PROCEDURE)\b/i.test(source);
  if (hasProcedureDefinition && source.trim()) {
    return { statements: [source.trim()], warnings };
  }
  return { statements: mergeSqlPreambleStatements(statements, false), warnings };
}

function queryType(sql: string): string {
  const leading = stripSqlPreambles(stripSqlComments(sql));
  const match = QUERY_TYPE.exec(leading.slice(0, 500));
  return match ? match[1].toUpperCase() : 'UNKNOWN';
}

function classify(sql: string, heading: string | null): [string, string, string | null] {
  const leadingMatch = LEADING_COMMENTS.exec(sql);
  const comments = leadingMatch ? leadingMatch[0] : '';
  const context = `${heading || ''}\n${comments}`.toLowerCase();
  const matched = (['rollback', 'backup', 'development'] as const).filter((group) =>
    STAGE_KEYWORDS[group].some((kw) => context.includes(kw)),
  );
  if (matched.length === 1) {
    return [matched[0], queryType(sql), null];
  }
  if (matched.length > 1) {
    return ['NEEDS_REVIEW', queryType(sql), 'Conflicting stage indicators identified; assign the stage during review.'];
  }
  return ['NEEDS_REVIEW', queryType(sql), 'No explicit stage heading/comment identified; assign the stage during review.'];
}

export function buildStatements(
  blocks: CodeBlock[],
  params: { sourceKind: string; sourceId: string; sourceVersion: number | null },
): { statements: ParsedStatement[]; warnings: string[] } {
  const output: ParsedStatement[] = [];
  const warnings: string[] = [];
  let ordinal = 0;

  const parsedBlocks = mergeSqlPreambleEntries(blocks);
  for (const block of parsedBlocks) {
    const { statements: pieces, warnings: blockWarnings } = splitSqlStatements(block.text);
    for (const w of blockWarnings) {
      warnings.push(`Block ${block.index}: ${w}`);
    }
    pieces.forEach((sql, idx) => {
      ordinal += 1;
      let [group, qType, reason] = classify(sql, block.heading);
      if (blockWarnings.length > 0) {
        group = 'NEEDS_REVIEW';
        reason = blockWarnings.join('; ');
      }
      const digest = crypto.createHash('sha256').update(sql, 'utf-8').digest('hex');
      const sqlPreview = sql.length <= 16_384 ? sql : `${sql.slice(0, 16_381)}...`;
      output.push({
        id: `${params.sourceKind}-${params.sourceId}-${block.index}-${idx + 1}`,
        ordinal,
        group,
        query_type: qType,
        kind: qType,
        sql,
        sql_preview: sqlPreview,
        sql_truncated: sql.length > 16_384,
        review_required: group === 'NEEDS_REVIEW',
        sql_sha256: digest,
        source_kind: params.sourceKind,
        source_id: params.sourceId,
        source_version: params.sourceVersion,
        block_index: block.index,
        heading: block.heading,
        review_reason: reason,
      });
    });
  }

  return { statements: output, warnings };
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .trim();
}

function extractSqlFromHtml(fragment: string): string[] {
  const normalized = fragment.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, inner: string) =>
    escapeHtmlBasic(inner),
  );
  const blocks = extractCodeBlocks(normalized);
  if (blocks.length > 0) {
    return mergeSqlPreambleEntries(blocks.map((block) => ({ text: stripLeadingSourceCaption(block.text) })))
      .map((block) => block.text)
      .filter(Boolean);
  }
  const plain = stripTags(normalized);
  const executablePlain = stripLeadingSourceCaption(plain);
  if (executablePlain && startsWithSqlCommand(executablePlain)) {
    return [executablePlain];
  }
  return [];
}

function cleanIdent(raw: string): string {
  return raw.replace(/[\[\]`"]/g, '').trim();
}

function extractIpFromText(text: string): string | null {
  const match = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/.exec(text);
  return match ? match[0] : null;
}

function extractDatabaseFromSql(sql: string, contextText = ''): string {
  const cleanSql = stripSqlComments(sql);
  const useMatch = /\bUSE\s+\[?([A-Za-z0-9_$-]+)\]?\s*;?/i.exec(cleanSql);
  if (useMatch) {
    return useMatch[1];
  }
  const threePart = /\[?([A-Za-z0-9_$-]+)\]?\.\[?(?:dbo|public)\]?\.\[?[A-Za-z0-9_$-]+\]?/i.exec(cleanSql);
  if (threePart) {
    return threePart[1];
  }
  const ctxMatch = /\b(BRISURF_CHANNEL|BRISURF|[A-Z][A-Z0-9_]{2,30})\b/.exec(contextText);
  return ctxMatch ? ctxMatch[1] : 'DEFAULT';
}

function extractObjectNameFromSql(sql: string): string {
  const cleaned = stripSqlPreambles(stripSqlComments(sql));
  const patterns: RegExp[] = [
    /\bSELECT\s+\*\s+INTO\s+(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bCREATE\s+(?:OR\s+ALTER\s+)?(?:PROC|PROCEDURE|FUNCTION)\s+(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bALTER\s+(?:PROC|PROCEDURE|FUNCTION)\s+(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bDROP\s+(?:PROC|PROCEDURE|FUNCTION)\s+(?:IF\s+EXISTS\s+)?(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bCREATE\s+(?:UNIQUE\s+)?(?:CLUSTERED\s+|NONCLUSTERED\s+)?INDEX\s+\[?([A-Za-z0-9_]+)\]?/i,
    /\bDROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bALTER\s+INDEX\s+\[?([A-Za-z0-9_]+)\]?/i,
    /\b(?:CREATE|ALTER|DROP|TRUNCATE)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bDELETE\s+(?:[A-Za-z_#@][A-Za-z0-9_$#@]*\s+)?FROM\s+(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bDELETE\s+(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\b(?:INSERT\s+(?:INTO\s+)?|MERGE\s+(?:INTO\s+)?)(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bUPDATE\s+[A-Za-z_#@][A-Za-z0-9_$#@]*\s+SET\b[\s\S]*?\bFROM\s+(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\b(?:UPDATE|FROM)\s+(?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?/i,
    /\bsp_helptext\s+['"](?:\[?[A-Za-z0-9_]+\]?\.)?\[?([A-Za-z0-9_]+)\]?['"]/i,
  ];
  for (const rx of patterns) {
    const m = rx.exec(cleaned);
    if (m?.[1]) {
      const candidate = cleanIdent(m[1]);
      if (candidate.toUpperCase() !== 'DBO' && candidate.toUpperCase() !== 'PUBLIC') {
        return candidate;
      }
    }
  }
  return 'SQL_Object';
}

function inferSopContextTypeFromSql(
  sql: string,
  fallback: SopItem['context_type'],
): SopItem['context_type'] {
  const normalized = stripSqlPreambles(stripSqlComments(sql));
  if (/^(?:CREATE|ALTER|DROP)(?:\s+OR\s+ALTER)?\s+(?:PROC(?:EDURE)?|FUNCTION)\b/i.test(normalized)
    || /^(?:IF\b[\s\S]*?\b(?:CREATE|ALTER|DROP)(?:\s+OR\s+ALTER)?\s+(?:PROC(?:EDURE)?|FUNCTION)\b)/i.test(normalized)) {
    return 'Stored Procedure';
  }
  if (/^(?:CREATE|ALTER|DROP)\s+(?:(?:UNIQUE|CLUSTERED|NONCLUSTERED)\s+)*INDEX\b/i.test(normalized)
    || /^(?:IF\b[\s\S]*?\b(?:CREATE|ALTER|DROP)\s+(?:(?:UNIQUE|CLUSTERED|NONCLUSTERED)\s+)*INDEX\b)/i.test(normalized)) {
    return 'Index';
  }
  if (/^(?:EXEC(?:UTE)?|CALL)\b/i.test(normalized)) {
    return 'Stored Procedure';
  }
  if (/\b(?:CREATE|ALTER|DROP|TRUNCATE)\s+TABLE\b|\bSELECT\b[\s\S]*?\bINTO\s+/i.test(normalized)) {
    return 'Table';
  }
  if (/\b(?:INSERT(?:\s+INTO)?|UPDATE\b[\s\S]*?\bSET\b|DELETE\b|MERGE(?:\s+INTO)?)\b/i.test(normalized)) {
    return fallback === 'Table' ? 'Table' : 'Data';
  }
  return fallback;
}

function extractSqlObjectNames(sql: string, contextType: SopItem['context_type']): string[] {
  const commandPatterns: Partial<Record<NonNullable<SopItem['context_type']>, RegExp>> = {
    'Stored Procedure': /\b(?:CREATE|ALTER|DROP)\s+(?:OR\s+ALTER\s+)?(?:PROC(?:EDURE)?|FUNCTION)\b|\b(?:EXEC(?:UTE)?|CALL)\b/i,
    Index: /\b(?:CREATE\s+(?:(?:UNIQUE|CLUSTERED|NONCLUSTERED)\s+)*INDEX|ALTER\s+INDEX|DROP\s+INDEX)\b/i,
    Table: /\b(?:CREATE|ALTER|DROP|TRUNCATE)\s+TABLE\b|\bSELECT\b[\s\S]*?\bINTO\s+|\b(?:INSERT(?:\s+INTO)?|UPDATE\b[\s\S]*?\bSET\b|DELETE\b|MERGE(?:\s+INTO)?)\b/i,
    Data: /\b(?:INSERT(?:\s+INTO)?|UPDATE\b[\s\S]*?\bSET\b|DELETE\b|MERGE(?:\s+INTO)?|TRUNCATE\s+TABLE)\b/i,
  };
  const commandPattern = contextType ? commandPatterns[contextType] : null;
  if (!commandPattern) return [];

  const names: string[] = [];
  for (const statement of splitSqlStatements(sql).statements) {
    const executable = stripSqlPreambles(stripSqlComments(statement)).trim();
    if (!commandPattern.test(executable)) continue;
    const name = extractObjectNameFromSql(executable);
    if (name !== 'SQL_Object' && !names.some((existing) => existing.toLowerCase() === name.toLowerCase())) {
      names.push(name);
    }
  }
  return names;
}

function normalizeObjectName(value: string): string {
  return value
    .replace(/^\s*(?:(?:\d+)[.)]|[-*•●▪])\s*/, '')
    .replace(/[\[\]]/g, '')
    .split('.')
    .pop()
    ?.trim()
    .toLowerCase() || '';
}

function uniqueObjectNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.filter((name) => {
    const normalized = normalizeObjectName(name);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function appendSqlBatch(existing: string, next: string): string {
  const left = existing.trim();
  const right = next.trim();
  if (!left) return right;
  if (!right) return left;
  return `${left}\nGO\n${right}`;
}

function isExplicitVerificationBatch(sql: string): boolean {
  const comments = sql.match(/\/\*[\s\S]*?\*\/|--[^\r\n]*/g)?.join(' ') || '';
  return /\b(?:verifikasi|verification|validasi|script\s*check|pengecekan)\b/i.test(comments);
}

function isGeneratedDefaultCheck(item: SopItem): boolean {
  const objectNames = item.object_names?.length
    ? item.object_names
    : extractSqlObjectNames(item.script_execute, item.context_type);
  if (!objectNames.length) return false;
  const expected = objectNames
    .map((objectName) =>
      buildDefaultCheckScript(
        item.database,
        objectName,
        item.group_key,
        item.category,
        item.script_execute,
      ),
    )
    .reduce(appendSqlBatch, '');
  return item.script_check.trim() === expected.trim();
}

function mergeRowSopItems(
  rowItems: SopItem[],
  declaredObjectNames: string[],
  declaredListType: 'ordered' | 'unordered' | null,
): SopItem[] {
  const groups = new Map<string, SopItem[]>();
  for (const item of rowItems) {
    const key = [
      item.source_phase,
      item.ip_address,
      item.database.toLowerCase(),
      item.group_key,
      item.context_type || item.group_key,
      item.category,
    ].join('|');
    const group = groups.get(key) || [];
    group.push(item);
    groups.set(key, group);
  }

  return Array.from(groups.values()).map((group) => {
    const first = group[0];
    const sqlTargets = uniqueObjectNames(
      group.flatMap((item) => extractSqlObjectNames(item.script_execute, item.context_type)),
    );
    let objectNames = sqlTargets;

    if (groups.size === 1 && declaredObjectNames.length) {
      objectNames = declaredObjectNames.length === 1 && sqlTargets.length > 1
        ? sqlTargets
        : uniqueObjectNames(declaredObjectNames);
    } else if (declaredObjectNames.length && sqlTargets.length) {
      const targetNames = new Set(sqlTargets.map(normalizeObjectName));
      const matchingDeclaredNames = declaredObjectNames.filter((name) => targetNames.has(normalizeObjectName(name)));
      if (matchingDeclaredNames.length) {
        objectNames = uniqueObjectNames(matchingDeclaredNames);
      } else if (declaredObjectNames.length === 1) {
        objectNames = uniqueObjectNames(declaredObjectNames);
      }
    }

    const scripts = group.map((item) => item.script_execute);
    const scriptExecute = scripts.reduce(appendSqlBatch, '');
    const checks: string[] = [];
    for (const item of group) {
      const check = item.script_check.trim();
      if (check && !checks.some((existing) => existing.trim() === check)) checks.push(check);
    }
    const scriptCheck =
      sqlTargets.length > 1 && group.every(isGeneratedDefaultCheck)
        ? buildDefaultCheckScriptForObjects(
            first.database,
            sqlTargets,
            first.group_key,
            first.category,
            scriptExecute,
          )
        : checks.reduce(appendSqlBatch, '');

    return {
      ...first,
      object_name: first.object_name || objectNames[0] || 'SQL_Object',
      object_names: objectNames.length > 1 ? objectNames : undefined,
      object_list_type: objectNames.length > 1 ? declaredListType || first.object_list_type : null,
      script_execute: scriptExecute,
      script_check: scriptCheck,
      sql_sha256: crypto.createHash('sha256').update(scriptExecute, 'utf-8').digest('hex'),
    };
  });
}

function normalizeTableHeader(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function extractTableCells(rowHtml: string): Array<{ html: string; text: string; isHeader: boolean }> {
  const cells: Array<{ html: string; text: string; isHeader: boolean }> = [];
  const cellRegex = /<(t[dh])\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = cellRegex.exec(rowHtml)) !== null) {
    cells.push({
      html: match[2],
      text: stripTags(match[2]).replace(/\s+/g, ' ').trim(),
      isHeader: match[1].toLowerCase() === 'th',
    });
  }
  return cells;
}

function getTableCellValue(
  headers: string[],
  cells: Array<{ text: string }>,
  aliases: string[],
): string {
  const normalizedAliases = new Set(aliases.map(normalizeTableHeader));
  const index = headers.findIndex((header) => normalizedAliases.has(normalizeTableHeader(header)));
  return index >= 0 ? cells[index]?.text || '' : '';
}

function getTableCellObjectList(
  headers: string[],
  cells: Array<{ html: string }>,
  aliases: string[],
): { values: string[]; type: 'ordered' | 'unordered' | null } {
  const normalizedAliases = new Set(aliases.map(normalizeTableHeader));
  const index = headers.findIndex((header) => normalizedAliases.has(normalizeTableHeader(header)));
  if (index < 0 || !cells[index]) return { values: [], type: null };

  const html = cells[index].html;
  const listItems = Array.from(html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi))
    .map((match) => stripTags(match[1]))
    .filter(Boolean);
  if (listItems.length > 1) {
    return {
      values: listItems,
      type: /<ol\b/i.test(html) ? 'ordered' : 'unordered',
    };
  }

  const lines = stripTags(html)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const markedItems = lines.map((line) => {
    const match = /^(?:(\d+)[.)]|[-*•●▪])\s+(.+)$/.exec(line);
    return match ? { value: match[2].trim(), type: match[1] ? 'ordered' as const : 'unordered' as const } : null;
  });
  if (markedItems.length > 1 && markedItems.every(Boolean)) {
    return {
      values: markedItems.map((item) => item!.value),
      type: markedItems[0]!.type,
    };
  }
  return { values: [], type: null };
}

function extractDatabaseFromContext(contextText: string): string {
  const match = /\b(?:database|db)\s*[:=]\s*['"]?([A-Za-z0-9_$-]+)/i.exec(contextText);
  return match?.[1] || '';
}

function splitSqlGoBatches(source: string): string[] {
  const batches: string[] = [];
  let batchStart = 0;
  let quote: string | null = null;
  let bracketIdentifier = false;
  let dollarTag: string | null = null;
  let blockDepth = 0;
  let lineStart = 0;

  while (lineStart <= source.length) {
    const lineEnd = source.indexOf('\n', lineStart);
    const end = lineEnd === -1 ? source.length : lineEnd;
    const line = source.slice(lineStart, end).replace(/\r$/, '');
    const isDelimiter =
      !quote &&
      !bracketIdentifier &&
      !dollarTag &&
      blockDepth === 0 &&
      /^\s*GO\s*;?\s*$/i.test(line);
    if (isDelimiter) {
      const batch = source.slice(batchStart, lineStart).trim();
      if (batch) batches.push(batch);
      batchStart = lineEnd === -1 ? source.length : lineEnd + 1;
      lineStart = batchStart;
      if (lineEnd === -1) break;
      continue;
    }

    let index = lineStart;
    while (index < end) {
      const char = source[index];
      const next = source[index + 1] || '';
      if (dollarTag) {
        if (source.startsWith(dollarTag, index)) {
          index += dollarTag.length;
          dollarTag = null;
        } else index += 1;
        continue;
      }
      if (blockDepth > 0) {
        if (char === '/' && next === '*') {
          blockDepth += 1;
          index += 2;
        } else if (char === '*' && next === '/') {
          blockDepth -= 1;
          index += 2;
        } else index += 1;
        continue;
      }
      if (quote) {
        if (char === quote && next === quote) index += 2;
        else if (char === quote) {
          quote = null;
          index += 1;
        } else index += 1;
        continue;
      }
      if (bracketIdentifier) {
        if (char === ']' && next === ']') index += 2;
        else if (char === ']') {
          bracketIdentifier = false;
          index += 1;
        } else index += 1;
        continue;
      }
      if (char === '-' && next === '-') break;
      if (char === '/' && next === '*') {
        blockDepth = 1;
        index += 2;
      } else if (char === "'" || char === '"' || char === '`') {
        quote = char;
        index += 1;
      } else if (char === '[') {
        bracketIdentifier = true;
        index += 1;
      } else if (char === '$') {
        const tag = DOLLAR_TAG.exec(source.slice(index));
        if (tag) {
          dollarTag = tag[0];
          index += dollarTag.length;
        } else index += 1;
      } else index += 1;
    }
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }

  const finalBatch = source.slice(batchStart).trim();
  if (finalBatch) batches.push(finalBatch);
  const merged: string[] = [];
  let preamble: string[] = [];
  let preambleHasUse = false;

  for (const batch of batches.length ? batches : [source.trim()].filter(Boolean)) {
    const normalizedPreamble = normalizeSqlPreamble(batch);
    if (normalizedPreamble) {
      const batchHasUse = /\bUSE\s+(?:\[[^\]]+\]|"[^"]+"|[A-Za-z0-9_$#-]+)/i.test(stripSqlComments(normalizedPreamble));
      if (batchHasUse && preambleHasUse) {
        preamble = [normalizedPreamble];
      } else {
        preamble.push(normalizedPreamble);
      }
      if (batchHasUse) preambleHasUse = true;
      continue;
    }

    merged.push(
      preamble.length
        ? joinSqlPreamble(preamble, batch, true)
        : batch,
    );
  }

  return merged;
}

function inferSopGroupAndCategory(sql: string, heading: string | null): {
  group_key: SopGroupKey;
  group_stage: 'backup' | 'development' | 'rollback';
  category: string;
} {
  const cleanSql = stripSqlComments(sql);
  const normalizedSql = stripSqlPreambles(cleanSql);
  const leadingComments = extractLeadingComments(sql);
  const isRollbackContext = /\b(rollback|revert|undo|pemulihan)\b/i.test(heading || '');
  const hasRollbackComment = /--\s*rollback\b/i.test(leadingComments);

  const directProcMatch = /^(CREATE|ALTER|DROP)(?:\s+OR\s+ALTER)?\s+(?:PROC|PROCEDURE|FUNCTION)\b/i.exec(normalizedSql);
  const directExecMatch = /^(?:EXEC(?:UTE)?|CALL)\b/i.exec(normalizedSql);
  const directIndexMatch = /^(CREATE|ALTER|DROP)\s+(?:(?:UNIQUE|CLUSTERED|NONCLUSTERED)\s+)*INDEX\b/i.exec(normalizedSql);
  const directTableMatch = /^(CREATE|ALTER|DROP)\s+TABLE\b/i.exec(normalizedSql);
  const directTruncateMatch = /^TRUNCATE\s+TABLE\b/i.exec(normalizedSql);
  const directDataMatch = /^(INSERT\b|UPDATE\b[\s\S]*?\bSET\b|DELETE\b|MERGE\b)/i.exec(normalizedSql);

  const isGuardedBlock = /^IF\b/i.test(normalizedSql) && !directProcMatch;
  const guardedProcMatch = isGuardedBlock
    ? /\b(CREATE|ALTER|DROP)(?:\s+OR\s+ALTER)?\s+(?:PROC|PROCEDURE|FUNCTION)\b/i.exec(normalizedSql)
    : null;
  const guardedIndexMatch = isGuardedBlock
    ? /\b(CREATE|ALTER|DROP)\s+(?:(?:UNIQUE|CLUSTERED|NONCLUSTERED)\s+)*INDEX\b/i.exec(normalizedSql)
    : null;
  const guardedTableMatch = isGuardedBlock
    ? /\b(CREATE|ALTER|DROP)\s+TABLE\b/i.exec(normalizedSql)
    : null;
  const guardedTruncateMatch = isGuardedBlock
    ? /\bTRUNCATE\s+TABLE\b/i.exec(normalizedSql)
    : null;
  const guardedDataMatch = isGuardedBlock
    ? /\b(INSERT(?:\s+INTO)?|UPDATE\b[\s\S]*?\bSET\b|DELETE\b|MERGE(?:\s+INTO)?)\b/i.exec(normalizedSql)
    : null;

  const procedureOperation = (directProcMatch?.[1] || guardedProcMatch?.[1])?.toLowerCase();
  const procedureExecution = Boolean(directExecMatch);
  const indexOperation = (directIndexMatch?.[1] || guardedIndexMatch?.[1])?.toLowerCase();
  const tableOperation = (directTableMatch?.[1] || guardedTableMatch?.[1])?.toLowerCase();
  const dataOperation = directTruncateMatch || guardedTruncateMatch
    ? 'delete'
    : (directDataMatch?.[1] || guardedDataMatch?.[1])?.toLowerCase();

  const isProcedure = Boolean(procedureOperation || procedureExecution);
  const isIndex = Boolean(indexOperation);
  const isTemporaryTable = /^(?:IF\b[\s\S]*?)?(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:\[[^\]]+\]\.)?##?\w+/i.test(normalizedSql);
  const tableDdl = Boolean(tableOperation) && !isTemporaryTable;
  const isDml = Boolean(dataOperation);

  const procedureContext = /\(stored\s*procedure\)|\(sp\)|\bstored\s*procedure\b|\bsp\b/i.test(heading || '');
  const indexContext = /\bdeployment\s+index\b|\(index\)/i.test(heading || '');
  const isDataContext = /\((?:data|dml|config)\)|\bpra\s+deployment\b/i.test(heading || '');

  const indexCategory = indexOperation === 'alter'
    ? 'Alter Index'
    : indexOperation === 'drop'
      ? 'Drop Index'
      : 'Create Index';
  const tableCategory = tableOperation === 'create'
    ? 'Create Table'
    : tableOperation === 'drop'
      ? 'Drop Table'
      : 'Alter Table';
  const procedureCategory = procedureOperation === 'create'
    ? 'Create SP'
    : procedureOperation === 'drop'
      ? 'Drop SP'
      : procedureOperation === 'alter'
        ? 'Alter SP'
        : procedureExecution
          ? 'Execute SP'
          : 'Alter SP';
  const dataCategory = dataOperation?.startsWith('insert')
    ? 'Insert Data'
    : dataOperation?.startsWith('update')
      ? 'Update Data'
      : dataOperation?.startsWith('delete')
        ? 'Delete Data'
        : dataOperation?.startsWith('merge')
          ? 'Merge Data'
          : 'Perubahan Data';

  const rollback = isRollbackContext || hasRollbackComment;

  if (rollback) {
    if (isIndex) {
      return {
        group_key: 'group-rb-index',
        group_stage: 'rollback',
        category: indexCategory,
      };
    }
    if (isProcedure) {
      return {
        group_key: 'group-rb-sp',
        group_stage: 'rollback',
        category: procedureCategory,
      };
    }
    if (tableDdl) {
      return {
        group_key: 'group-rb-sp',
        group_stage: 'rollback',
        category: tableCategory,
      };
    }
    if (isDml) {
      return {
        group_key: 'group-rb-sp',
        group_stage: 'rollback',
        category: dataCategory,
      };
    }
    if (indexContext) {
      return {
        group_key: 'group-rb-index',
        group_stage: 'rollback',
        category: indexCategory,
      };
    }
    if (procedureContext) {
      return {
        group_key: 'group-rb-sp',
        group_stage: 'rollback',
        category: procedureCategory,
      };
    }
    return {
      group_key: 'group-rb-sp',
      group_stage: 'rollback',
      category: 'Rollback Table',
    };
  }

  const intoMatch = /\bINTO\s+((?:\[[^\]]+\]|[#A-Za-z0-9_$-]+)(?:\.(?:\[[^\]]+\]|[#A-Za-z0-9_$-]+))?)/i.exec(cleanSql);
  const intoTarget = intoMatch?.[1]?.split('.').pop()?.replace(/[\[\]]/g, '') || '';
  const backupTargetSuffix =
    /(?:_BAK|_BACKUP|_\d{8})$/i.test(intoTarget) ||
    /\bINSERT\s+(?:INTO\s+)?(?:(?:\[[^\]]+\]|[A-Za-z0-9_$-]+)\.)?(?:\[[^\]]+\]|[A-Za-z0-9_$-]+)_(?:BAK|BACKUP|[0-9]{8})\b/i.test(cleanSql);
  const backupSelectInto = !isProcedure &&
    /\bSELECT\b[\s\S]*?\bINTO\s+(?:(?:\[[^\]]+\]|[A-Za-z0-9_$-]+)\.)?(?:\[[^\]]+\]|[#A-Za-z0-9_$-]+)\s+FROM\b/i.test(normalizedSql);
  const backupLabel = /\bbackup\b|\bback\s+up\b/i.test(heading || '');
  const isBackup = backupLabel || (!isProcedure && (backupSelectInto || backupTargetSuffix));
  if (isBackup) {
    if (isProcedure || /\bsp_helptext\b/i.test(cleanSql) || /\b(stored\s*procedure|store\s*procedure|\(sp\))/i.test(heading || '')) {
      return {
        group_key: 'group-backup',
        group_stage: 'backup',
        category: 'Backup Store Procedure',
      };
    }
    if (/\bbackup\s+table\b|\(table\)/i.test(heading || '') || backupTargetSuffix) {
      return {
        group_key: 'group-backup',
        group_stage: 'backup',
        category: 'Backup Table',
      };
    }
    return {
      group_key: 'group-backup',
      group_stage: 'backup',
      category: 'Backup Data',
    };
  }

  if (tableDdl) {
    return {
      group_key: 'group-query',
      group_stage: 'development',
      category: tableCategory,
    };
  }

  if (isProcedure) {
    return {
      group_key: 'group-sp',
      group_stage: 'development',
      category: procedureCategory,
    };
  }

  if (isIndex) {
    return {
      group_key: 'group-index',
      group_stage: 'development',
      category: indexCategory,
    };
  }

  if (isDml) {
    return {
      group_key: 'group-query',
      group_stage: 'development',
      category: dataCategory,
    };
  }

  if (indexContext) {
    return {
      group_key: 'group-index',
      group_stage: 'development',
      category: indexCategory,
    };
  }

  if (procedureContext) {
    return {
      group_key: 'group-sp',
      group_stage: 'development',
      category: procedureCategory,
    };
  }

  if (isDataContext) {
    return {
      group_key: 'group-query',
      group_stage: 'development',
      category: dataCategory,
    };
  }

  return {
    group_key: 'group-query',
    group_stage: 'development',
    category: 'Perubahan Data',
  };
}

function splitQualifiedIdentifier(value: string): string[] {
  return value
    .split('.')
    .map((part) => part.trim().replace(/^\[|\]$/g, '').replace(/\]\]/g, ']'))
    .filter(Boolean);
}

function extractIndexTableName(sourceSql: string, indexName: string): string {
  const cleanSql = stripSqlPreambles(stripSqlComments(sourceSql));
  const escapedName = indexName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const specificMatch = new RegExp(
    `\\bINDEX\\s+(?:IF\\s+EXISTS\\s+)?(?:\\[?${escapedName}\\]?)\\s+ON\\s+((?:\\[[^\\]]+\\]|[A-Za-z0-9_$-]+)(?:\\.(?:\\[[^\\]]+\\]|[A-Za-z0-9_$-]+)){0,2})`,
    'i',
  ).exec(cleanSql);
  if (specificMatch?.[1]) {
    return specificMatch[1];
  }
  const genericMatch = /\b(?:CREATE|ALTER|DROP)\s+(?:(?:UNIQUE|CLUSTERED|NONCLUSTERED)\s+)*INDEX\s+(?:IF\s+EXISTS\s+)?(?:\[[^\]]+\]|[A-Za-z0-9_$-]+)\s+ON\s+((?:\[[^\]]+\]|[A-Za-z0-9_$-]+)(?:\.(?:\[[^\]]+\]|[A-Za-z0-9_$-]+)){0,2})/i.exec(cleanSql);
  return genericMatch?.[1] || '';
}

function buildDefaultCheckScript(
  database: string,
  objectName: string,
  groupKey: SopGroupKey,
  category: string,
  sourceSql: string,
): string {
  const useLine = database && database !== 'DEFAULT' ? `USE [${database.replace(/]/g, ']]')}];\nGO\n` : '';
  const identifierParts = splitQualifiedIdentifier(objectName);
  const name = identifierParts[identifierParts.length - 1] || objectName;
  const schema = identifierParts.length > 1 ? identifierParts[identifierParts.length - 2] : 'dbo';
  const quotedObjectName = `[${schema.replace(/]/g, ']]')}].[${name.replace(/]/g, ']]')}]`;
  const qualifiedName = `${schema}.${name}`.replace(/'/g, "''");
  const escapedObjectName = name.replace(/'/g, "''");
  const indexTableName = extractIndexTableName(sourceSql, name);
  const indexTableParts = splitQualifiedIdentifier(indexTableName);
  const indexTable = indexTableParts[indexTableParts.length - 1] || '';
  const indexSchema = indexTableParts.length > 1 ? indexTableParts[indexTableParts.length - 2] : 'dbo';
  const qualifiedIndexTable = `${indexSchema}.${indexTable}`.replace(/'/g, "''");
  const indexObjectIdFilter = indexTable
    ? ` AND i.object_id = OBJECT_ID(N'${qualifiedIndexTable}', N'U')`
    : '';
  const isFunction = /\b(?:CREATE|ALTER|DROP)(?:\s+OR\s+ALTER)?\s+FUNCTION\b/i.test(stripSqlComments(sourceSql));

  if (category === 'Create Table') {
    return `${useLine}SELECT N'${escapedObjectName}' AS table_name, OBJECT_ID(N'${qualifiedName}', N'U') AS object_id, CASE WHEN OBJECT_ID(N'${qualifiedName}', N'U') IS NOT NULL THEN N'EXISTS' ELSE N'NOT_FOUND' END AS table_status;`;
  }
  if (category === 'Alter Table') {
    return `${useLine}SELECT c.name, c.column_id, t.name AS data_type, c.max_length, c.is_nullable FROM sys.columns AS c JOIN sys.types AS t ON t.user_type_id = c.user_type_id WHERE c.object_id = OBJECT_ID(N'${qualifiedName}', N'U') ORDER BY c.column_id;`;
  }
  if (category === 'Drop Table') {
    return `${useLine}SELECT N'${escapedObjectName}' AS table_name, OBJECT_ID(N'${qualifiedName}', N'U') AS object_id, CASE WHEN OBJECT_ID(N'${qualifiedName}', N'U') IS NULL THEN 1 ELSE 0 END AS is_absent;`;
  }
  if (category === 'Insert Data') {
    return `${useLine}SELECT N'INSERT' AS operation, COUNT_BIG(*) AS row_count FROM ${quotedObjectName};`;
  }
  if (category === 'Update Data') {
    return `${useLine}SELECT N'UPDATE' AS operation, COUNT_BIG(*) AS row_count FROM ${quotedObjectName};`;
  }
  if (category === 'Delete Data') {
    return `${useLine}SELECT N'DELETE' AS operation, COUNT_BIG(*) AS remaining_rows FROM ${quotedObjectName};`;
  }
  if (category === 'Merge Data') {
    return `${useLine}SELECT N'MERGE' AS operation, COUNT_BIG(*) AS row_count FROM ${quotedObjectName};`;
  }
  if (category === 'Backup Table' || category === 'Backup Data') {
    return `${useLine}IF OBJECT_ID(N'${qualifiedName}', N'U') IS NOT NULL SELECT N'${escapedObjectName}' AS backup_table, OBJECT_ID(N'${qualifiedName}', N'U') AS object_id, COUNT_BIG(*) AS row_count FROM ${quotedObjectName} ELSE SELECT N'${escapedObjectName}' AS backup_table, NULL AS object_id, CAST(0 AS BIGINT) AS row_count;`;
  }
  if (groupKey === 'group-sp' || groupKey === 'group-rb-sp' || /\bSP\b|Store Procedure/i.test(category)) {
    if (isFunction) {
      if (category === 'Drop SP') {
        return `${useLine}SELECT N'${escapedObjectName}' AS object_name, OBJECT_ID(N'${qualifiedName}') AS object_id, CASE WHEN OBJECT_ID(N'${qualifiedName}') IS NULL THEN 1 ELSE 0 END AS is_absent;`;
      }
      if (category === 'Alter SP') {
        return `${useLine}SELECT name, modify_date, OBJECT_DEFINITION(object_id) AS definition FROM sys.objects WHERE object_id = OBJECT_ID(N'${qualifiedName}');`;
      }
      return `${useLine}SELECT name, create_date, modify_date, type_desc FROM sys.objects WHERE object_id = OBJECT_ID(N'${qualifiedName}');`;
    }
    if (category === 'Drop SP') {
      return `${useLine}SELECT N'${escapedObjectName}' AS procedure_name, OBJECT_ID(N'${qualifiedName}', N'P') AS object_id, CASE WHEN OBJECT_ID(N'${qualifiedName}', N'P') IS NULL THEN 1 ELSE 0 END AS is_absent;`;
    }
    if (category === 'Alter SP') {
      return `${useLine}SELECT name, modify_date, OBJECT_DEFINITION(object_id) AS definition FROM sys.procedures WHERE object_id = OBJECT_ID(N'${qualifiedName}', N'P');`;
    }
    if (category === 'Create SP') {
      return `${useLine}SELECT name, create_date, modify_date, type_desc FROM sys.procedures WHERE object_id = OBJECT_ID(N'${qualifiedName}', N'P');`;
    }
    if (category === 'Backup Store Procedure') {
      return `${useLine}SELECT name, modify_date, type_desc, LEN(OBJECT_DEFINITION(object_id)) AS definition_length FROM sys.procedures WHERE object_id = OBJECT_ID(N'${qualifiedName}', N'P');`;
    }
    return `${useLine}SELECT name, modify_date, type_desc, OBJECT_ID(N'${qualifiedName}', N'P') AS object_id FROM sys.procedures WHERE object_id = OBJECT_ID(N'${qualifiedName}', N'P');`;
  }
  if (groupKey === 'group-index' || groupKey === 'group-rb-index' || /index/i.test(category)) {
    if (category === 'Drop Index') {
      return `${useLine}SELECT N'${escapedObjectName}' AS index_name, CASE WHEN EXISTS (SELECT 1 FROM sys.indexes AS i WHERE i.name = N'${escapedObjectName}'${indexObjectIdFilter}) THEN 0 ELSE 1 END AS is_absent;`;
    }
    const columns = category === 'Alter Index' ? 'name, type_desc, is_unique, fill_factor, is_disabled' : 'name, type_desc, is_unique, is_disabled';
    return `${useLine}SELECT ${columns} FROM sys.indexes AS i WHERE i.name = N'${escapedObjectName}'${indexObjectIdFilter};`;
  }
  return `${useLine}SELECT N'${escapedObjectName}' AS table_name, OBJECT_ID(N'${qualifiedName}', N'U') AS object_id, COUNT_BIG(*) AS row_count FROM ${quotedObjectName};`;
}

function buildDefaultCheckScriptForObjects(
  database: string,
  objectNames: string[],
  groupKey: SopGroupKey,
  category: string,
  sourceSql: string,
): string {
  const names = uniqueObjectNames(objectNames);
  if (names.length < 2) {
    return names.length
      ? buildDefaultCheckScript(database, names[0]!, groupKey, category, sourceSql)
      : '';
  }

  const useLine = database && database !== 'DEFAULT'
    ? `USE [${database.replace(/]/g, ']]')}];\n`
    : '';
  const literal = (value: string) => `N'${value.replace(/'/g, "''")}'`;
  const identifier = (value: string) => `[${value.replace(/]/g, ']]')}]`;
  const qualifiedName = (value: string) => {
    const parts = splitQualifiedIdentifier(value);
    const name = parts[parts.length - 1] || value;
    const schema = parts.length > 1 ? parts[parts.length - 2]! : 'dbo';
    return { name, schema, qualified: `${schema}.${name}` };
  };
  const values = (rows: string[]) => rows.map((row) => `    (${row})`).join(',\n');
  const isFunction = /\b(?:CREATE|ALTER|DROP)(?:\s+OR\s+ALTER)?\s+FUNCTION\b/i.test(stripSqlComments(sourceSql));

  if (groupKey === 'group-sp' || groupKey === 'group-rb-sp' || /\bSP\b|Store Procedure/i.test(category)) {
    const targets = names.map(qualifiedName);
    const schemas = [...new Set(targets.map((target) => target.schema.toLowerCase()))];
    const useShortNames = schemas.length === 1;
    const commonSchema = targets[0]!.schema;
    const valuesRows = useShortNames
      ? targets.map((target) => literal(target.name))
      : targets.map((target) => literal(target.qualified));
    const tableAlias = useShortNames ? 'procedure_name' : 'qualified_name';
    const nameExpr = useShortNames ? 'v.procedure_name' : 'PARSENAME(v.qualified_name, 1)';
    const qualifiedExpr = useShortNames
      ? `${literal(`${commonSchema}.`)} + v.procedure_name`
      : 'v.qualified_name';
    const objectIdExpr = `OBJECT_ID(${qualifiedExpr}${isFunction ? '' : ", N'P'"})`;
    const targetValues = `FROM (VALUES\n${values(valuesRows)}) AS v(${tableAlias})`;

    if (category === 'Drop SP') {
      return `${useLine}SELECT ${nameExpr} AS procedure_name, ${objectIdExpr} AS object_id, CASE WHEN ${objectIdExpr} IS NULL THEN 1 ELSE 0 END AS is_absent\n${targetValues};`;
    }
    if (category === 'Alter SP') {
      const source = isFunction ? 'sys.objects' : 'sys.procedures';
      return `${useLine}SELECT ${nameExpr} AS object_name, o.modify_date, OBJECT_DEFINITION(o.object_id) AS definition\n${targetValues}\nLEFT JOIN ${source} AS o ON o.object_id = ${objectIdExpr};`;
    }
    if (category === 'Backup Store Procedure' && !isFunction) {
      return `${useLine}SELECT ${nameExpr} AS procedure_name, p.modify_date, p.type_desc, LEN(OBJECT_DEFINITION(p.object_id)) AS definition_length\n${targetValues}\nLEFT JOIN sys.procedures AS p ON p.object_id = ${objectIdExpr};`;
    }
    if (category === 'Create SP' || isFunction) {
      const source = isFunction ? 'sys.objects' : 'sys.procedures';
      return `${useLine}SELECT ${nameExpr} AS procedure_name, p.create_date, p.modify_date, p.type_desc\n${targetValues}\nLEFT JOIN ${source} AS p ON p.object_id = ${objectIdExpr};`;
    }
    return `${useLine}SELECT ${nameExpr} AS procedure_name, p.modify_date, p.type_desc, ${objectIdExpr} AS object_id\n${targetValues}\nLEFT JOIN ${isFunction ? 'sys.objects' : 'sys.procedures'} AS p ON p.object_id = ${objectIdExpr};`;
  }

  if (groupKey === 'group-index' || groupKey === 'group-rb-index' || /index/i.test(category)) {
    const targets = names.map((value) => {
      const parts = splitQualifiedIdentifier(value);
      const indexName = parts[parts.length - 1] || value;
      let tableParts = parts.length >= 3 ? parts.slice(-3, -1) : [];
      if (!tableParts.length) {
        const extracted = splitQualifiedIdentifier(extractIndexTableName(sourceSql, indexName));
        tableParts = extracted.length > 1 ? extracted.slice(-2) : extracted;
      }
      if (tableParts.length === 1) tableParts.unshift('dbo');
      const tableName = tableParts.length ? tableParts.join('.') : '';
      return { indexName, tableName };
    });
    const targetValues = `FROM (VALUES\n${values(
      targets.map((target) => `${literal(target.indexName)}, ${literal(target.tableName)}`),
    )}) AS v(index_name, table_name)`;
    const join =
      `LEFT JOIN sys.indexes AS i ON i.name = v.index_name AND ` +
      `(v.table_name = N'' OR i.object_id = OBJECT_ID(v.table_name, N'U'))`;
    if (category === 'Drop Index') {
      return `${useLine}SELECT v.index_name, CASE WHEN i.index_id IS NULL THEN 1 ELSE 0 END AS is_absent\n${targetValues}\n${join};`;
    }
    const columns = category === 'Alter Index'
      ? 'i.type_desc, i.is_unique, i.fill_factor, i.is_disabled'
      : 'i.type_desc, i.is_unique, i.is_disabled';
    return `${useLine}SELECT v.index_name AS name, ${columns}\n${targetValues}\n${join};`;
  }

  const targets = names.map((value) => {
    const target = qualifiedName(value);
    return {
      ...target,
      quoted: `${identifier(target.schema)}.${identifier(target.name)}`,
      literal: literal(target.qualified),
    };
  });
  const targetValues = `FROM (VALUES\n${values(targets.map((target) => target.literal))}) AS v(table_name)`;

  if (category === 'Create Table' || category === 'Drop Table') {
    const stateExpr = category === 'Create Table'
      ? `CASE WHEN OBJECT_ID(v.table_name, N'U') IS NOT NULL THEN N'EXISTS' ELSE N'NOT_FOUND' END AS table_status`
      : `CASE WHEN OBJECT_ID(v.table_name, N'U') IS NULL THEN 1 ELSE 0 END AS is_absent`;
    return `${useLine}SELECT v.table_name, OBJECT_ID(v.table_name, N'U') AS object_id, ${stateExpr}\n${targetValues};`;
  }
  if (category === 'Alter Table') {
    return `${useLine}SELECT v.table_name, c.name, c.column_id, t.name AS data_type, c.max_length, c.is_nullable\n${targetValues}\nLEFT JOIN sys.columns AS c ON c.object_id = OBJECT_ID(v.table_name, N'U')\nLEFT JOIN sys.types AS t ON t.user_type_id = c.user_type_id\nORDER BY v.table_name, c.column_id;`;
  }
  if (category === 'Backup Table' || category === 'Backup Data') {
    return `${useLine}SELECT v.table_name, OBJECT_ID(v.table_name, N'U') AS object_id, COALESCE(SUM(CONVERT(BIGINT, ps.row_count)), 0) AS row_count\n${targetValues}\nLEFT JOIN sys.dm_db_partition_stats AS ps ON ps.object_id = OBJECT_ID(v.table_name, N'U') AND ps.index_id IN (0, 1)\nGROUP BY v.table_name;`;
  }

  const operation = category === 'Insert Data'
    ? 'INSERT'
    : category === 'Update Data'
      ? 'UPDATE'
      : category === 'Delete Data'
        ? 'DELETE'
        : category === 'Merge Data'
          ? 'MERGE'
          : null;
  const countAlias = category === 'Delete Data' ? 'remaining_rows' : 'row_count';
  const statements = targets.map((target) => {
    const operationSelect = operation ? `${literal(operation)} AS operation, ` : '';
    return `SELECT ${literal(target.qualified)} AS table_name, ${operationSelect}COUNT_BIG(*) AS ${countAlias} FROM ${target.quoted}`;
  });
  return `${useLine}${statements.join('\nUNION ALL\n')};`;
}

function isCheckOnlyBlock(sql: string, heading: string | null): boolean {
  const h = (heading || '').toLowerCase();
  if (/\b(script\s*check|verifikasi|verification|validasi|pengecekan)\b/i.test(h)) {
    return true;
  }
  const trimmed = stripSqlPreambles(stripSqlComments(sql));
  return /^SELECT\b/i.test(trimmed) && !/\bSELECT\s+\*\s+INTO\b/i.test(trimmed);
}

export function extractSopItems(
  storageBody: string,
  options?: { defaultIp?: string | null; blocks?: CodeBlock[] },
): {
  items: SopItem[];
  target_ip: string;
  schedule_label: string;
} {
  const defaultIp = options?.defaultIp?.trim() || extractIpFromText(storageBody) || '172.18.141.66';
  const scheduleMatch = /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|Mei|May|Jun|Jul|Agu|Aug|Sep|Okt|Oct|Nov|Des|Dec)\s+\d{4})\b/i.exec(
    stripTags(storageBody),
  );
  const scheduleLabel = scheduleMatch ? scheduleMatch[1] : new Date().toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' });

  const items: SopItem[] = [];
  let activeRowVerificationSql: string[] | null = null;
  let lastHeading: string | null = null;
  const addItemsForSql = (
    sql: string,
    checkSql: string,
    heading: string | null,
    databaseValue: string,
    itemValue: string,
    itemValues: string[],
    itemListType: 'ordered' | 'unordered' | null,
    ipAddress: string,
    contextId: string | null,
    contextType: SopItem['context_type'],
    sourcePhase: SopItem['source_phase'],
  ) => {
    const executableSql = stripLeadingSourceCaption(sql);
    const hasProcedureDefinition = /\b(?:CREATE|ALTER)(?:\s+OR\s+ALTER)?\s+(?:PROC|PROCEDURE)\b/i.test(stripSqlComments(executableSql));
    const batches = hasProcedureDefinition ? [executableSql.trim()] : splitSqlGoBatches(executableSql);
    for (const batch of batches) {
      if (
        !batch ||
        isSqlPreamble(batch) ||
        !startsWithSqlCommand(batch)
      ) continue;
      if (activeRowVerificationSql && isExplicitVerificationBatch(batch)) {
        activeRowVerificationSql.push(batch);
        continue;
      }
      const sqlDatabase = extractDatabaseFromSql(batch);
      const db = sqlDatabase !== 'DEFAULT'
        ? sqlDatabase
        : databaseValue || extractDatabaseFromSql(executableSql, heading || '');
      const { group_key, group_stage, category } = inferSopGroupAndCategory(batch, heading);
      const batchContextType = inferSopContextTypeFromSql(batch, contextType);
      const batchObjectNames = extractSqlObjectNames(batch, batchContextType);
      const objName = itemValues.length > 1
        ? batchObjectNames[0] || itemValues[0] || itemValue || extractObjectNameFromSql(batch)
        : itemValues[0] || itemValue || batchObjectNames[0] || extractObjectNameFromSql(batch);
      const generatedCheck = (batchObjectNames.length ? batchObjectNames : [objName])
        .map((objectName) => buildDefaultCheckScript(db, objectName, group_key, category, batch))
        .reduce(appendSqlBatch, '');
      items.push({
        id: `sop-item-${items.length + 1}`,
        ordinal: items.length + 1,
        group_key,
        group_stage,
        source_phase: sourcePhase,
        ip_address: ipAddress || defaultIp,
        context_id: contextId,
        context_type: batchContextType,
        database: db,
        object_name: objName,
        object_names: batchObjectNames.length > 1 ? batchObjectNames : undefined,
        object_list_type: batchObjectNames.length > 1 ? itemListType : null,
        category,
        script_execute: batch,
        script_check: checkSql || generatedCheck,
        heading: heading || null,
        sql_sha256: crypto.createHash('sha256').update(batch, 'utf-8').digest('hex'),
      });
    }
  };

  // First pass: check Confluence HTML tables with embedded SQL code blocks
  const headingOrRowRegex =
    /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>|<p\b[^>]*>([\s\S]*?)<\/p>|<(table)\b[^>]*>|<\/(table)\s*>|<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  const tableHeadersStack: string[][] = [];
  let currentPhase: SopPhase = 'unknown';
  let currentIp = defaultIp;
  let currentObjectHint = 'UNKNOWN';
  let currentContextText = '';
  let contextCounter = 0;
  let currentContextId: string | null = null;
  let pendingSqlPreamble: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = headingOrRowRegex.exec(storageBody)) !== null) {
    if (match[1] && match[2]) {
      if (tableHeadersStack.length) continue;
      const h = stripTags(match[2]).replace(/\s+/g, ' ').trim();
      if (h) {
        lastHeading = h.slice(0, 300);
        if (match[1].toLowerCase() === 'h2' || match[1].toLowerCase() === 'h3') {
          currentPhase = phaseFromHeading(h) || currentPhase;
        }
      }
      continue;
    }
    if (match[3]) {
      if (tableHeadersStack.length) continue;
      const paragraph = stripTags(match[3]).replace(/\s+/g, ' ').trim();
      currentPhase = phaseFromHeading(paragraph) || currentPhase;
      const ip = extractIpFromText(paragraph);
      const hint = extractObjectHint(paragraph);
      if (ip || hint) {
        currentIp = ip || currentIp;
        currentObjectHint = hint || 'MIXED';
        currentContextText = paragraph.slice(0, 1000);
        contextCounter += 1;
        currentContextId = `context-${contextCounter}`;
      }
      continue;
    }
    if (match[4]) {
      tableHeadersStack.push([]);
      continue;
    }
    if (match[5]) {
      tableHeadersStack.pop();
      continue;
    }
    const rowHtml = match[6] || '';
    const cells = extractTableCells(rowHtml);
    if (cells.length === 0) continue;
    const headers = tableHeadersStack[tableHeadersStack.length - 1] || [];
    if (cells.some((cell) => cell.isHeader)) {
      if (tableHeadersStack.length) {
        tableHeadersStack[tableHeadersStack.length - 1] = cells.map((cell) => cell.text);
      }
      continue;
    }
    if (currentPhase !== 'pra_deployment' && currentPhase !== 'rollback') continue;
    const rowPlain = cells.map((cell) => cell.text).join(' | ');
    const sqlEntries: Array<{ text: string; header: string }> = [];
    const checkEntries: string[] = [];
    for (const [index, cell] of cells.entries()) {
      const header = headers[index] || '';
      const snippets = extractSqlFromHtml(cell.html);
      if ((!cell.text || cell.text === '-') && snippets.length === 0) continue;
      if (/\b(check|verification|verifikasi|validasi)\b/i.test(header)) {
        checkEntries.push(...snippets);
      } else {
        for (const text of snippets) sqlEntries.push({ text, header });
      }
    }
    if (sqlEntries.length === 0 && checkEntries.length === 0 && !headers.length && tableHeadersStack.length) {
      const rowHeaders = cells.map((cell) => cell.text);
      const normalizedHeaders = new Set(rowHeaders.map(normalizeTableHeader));
      const hasDatabaseHeader =
        normalizedHeaders.has('database') || normalizedHeaders.has('database name') || normalizedHeaders.has('db');
      const hasItemHeader = ['value item', 'item', 'object table', 'object', 'table'].some((header) =>
        normalizedHeaders.has(header),
      );
      const hasSqlHeader = ['query', 'sql', 'script execute', 'execute'].some((header) =>
        normalizedHeaders.has(header),
      );
      if (hasDatabaseHeader && hasItemHeader && hasSqlHeader) {
        tableHeadersStack[tableHeadersStack.length - 1] = rowHeaders;
        continue;
      }
    }
    if (sqlEntries.length === 0 && !headers.length) continue;
    const mergedSqlEntries = mergeSqlPreambleEntries(sqlEntries);
    const rowVerificationSql: string[] = [];
    if (mergedSqlEntries.length > 1 && checkEntries.length === 0) {
      const candidate = mergedSqlEntries[mergedSqlEntries.length - 1];
      if (isCheckOnlyBlock(candidate.text, lastHeading)) {
        rowVerificationSql.push(candidate.text);
        mergedSqlEntries.pop();
      }
    }
    const executableEntries: Array<{ text: string; header: string }> = [];
    for (const entry of mergedSqlEntries) {
      const preamble = normalizeSqlPreamble(entry.text);
      if (preamble) {
        pendingSqlPreamble.push(preamble);
        continue;
      }
      const text = pendingSqlPreamble.length
        ? joinSqlPreamble(pendingSqlPreamble, entry.text, true)
        : entry.text;
      pendingSqlPreamble = [];
      executableEntries.push({ ...entry, text });
    }
    if (!executableEntries.length) continue;
    const checkSql = checkEntries.join('\nGO\n');
    const explicitDatabase =
      getTableCellValue(headers, cells, ['Database', 'Database Name', 'DB']) ||
      extractDatabaseFromContext(rowPlain) ||
      extractDatabaseFromContext(currentContextText);
    const valueItem =
      getTableCellValue(headers, cells, ['Value Item', 'ValueItem']) ||
      getTableCellValue(headers, cells, ['Item']) ||
      getTableCellValue(headers, cells, ['Object / Table', 'Object/Table', 'Object', 'Table']);
    const itemList = getTableCellObjectList(headers, cells, [
      'Value Item',
      'ValueItem',
      'Item',
      'Object / Table',
      'Object/Table',
      'Object',
      'Table',
    ]);
    const declaredObjectNames = itemList.values.length
      ? itemList.values
      : valueItem
        ? [valueItem]
        : [];
    const ip = currentContextId
      ? currentIp
      : extractIpFromText(rowPlain) || currentIp || extractIpFromText(lastHeading || '') || defaultIp;
    const rowItemStart = items.length;
    activeRowVerificationSql = rowVerificationSql;
    for (const entry of executableEntries) {
      const heading = [currentPhase, lastHeading, currentContextText, currentObjectHint, entry.header, rowPlain]
        .filter(Boolean)
        .join(' | ')
        .slice(0, 2000);
      const contextType =
        normalizeSopContextType(currentObjectHint) || normalizeSopContextType(entry.header);
      addItemsForSql(
        entry.text.trim(),
        checkSql,
        heading,
        explicitDatabase,
        valueItem,
        itemList.values,
        itemList.type,
        ip,
        currentContextId,
        contextType,
        currentPhase === 'rollback' ? 'rollback' : 'pra_deployment',
      );
    }
    activeRowVerificationSql = null;
    const rowItems = items.splice(rowItemStart);
    const groupedRowItems = mergeRowSopItems(rowItems, declaredObjectNames, itemList.type);
    if (rowVerificationSql.length && groupedRowItems.length) {
      const finalItem = groupedRowItems[groupedRowItems.length - 1];
      finalItem.script_check = appendSqlBatch(finalItem.script_check, rowVerificationSql.reduce(appendSqlBatch, ''));
    }
    items.push(...groupedRowItems);
  }

  // Fallback pass: use extractCodeBlocks if table extraction found nothing (or attachment SQL)
  if (items.length === 0) {
    const blocks = mergeSqlPreambleEntries(options?.blocks || extractCodeBlocks(storageBody));
    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      if (storageBody && block.phase !== 'pra_deployment' && block.phase !== 'rollback') continue;
      if (isCheckOnlyBlock(block.text, block.heading) && items.length > 0) {
        // Attach as script_check to previous item if it didn't have an explicit check yet
        const prev = items[items.length - 1];
        prev.script_check = block.text.trim();
        continue;
      }
      const executeSql = block.text.trim();
      if (!executeSql) continue;
      let checkSql = '';
      if (i + 1 < blocks.length && isCheckOnlyBlock(blocks[i + 1].text, blocks[i + 1].heading)) {
        checkSql = blocks[i + 1].text.trim();
        i += 1;
      }
      const ip = block.ip_address || extractIpFromText(`${block.heading || ''}\n${executeSql}`) || defaultIp;
      const heading = [block.phase, block.heading, block.object_hint].filter(Boolean).join(' | ');
      addItemsForSql(
        executeSql,
        checkSql,
        heading,
        '',
        '',
        [],
        null,
        ip,
        block.context_id || null,
        normalizeSopContextType(block.object_hint || null),
        block.phase === 'rollback' || block.phase === 'pra_deployment' ? block.phase : null,
      );
    }
  }

  // Keep the execution order from the Confluence page.
  items.forEach((item, index) => {
    item.ordinal = index + 1;
  });

  items.forEach((item, index) => {
    item.id = `sop-item-${index + 1}`;
    item.ordinal = index + 1;
  });

  return {
    items,
    target_ip: items[0]?.ip_address || defaultIp,
    schedule_label: scheduleLabel,
  };
}
