import type { ElementNode } from './tree.js';

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);

const ATTR_NAME_ALIASES: Record<string, string> = {
  className: 'class',
  htmlFor: 'for',
};

const URL_ATTRIBUTES = new Set(['action', 'cite', 'data', 'formaction', 'href', 'manifest', 'poster', 'src', 'srcset', 'xlink:href']);
const ATTRIBUTE_NAME = /^[A-Za-z_:][A-Za-z0-9:._-]*$/;

function isSafeUrl(value: string): boolean {
  const compact = value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
  return !compact.startsWith('javascript:') && !compact.startsWith('vbscript:') && !compact.startsWith('data:text/html');
}

function isSafeUrlAttribute(name: string, value: string): boolean {
  if (name !== 'srcset') return isSafeUrl(value);
  return value.split(',').every((candidate) => {
    const url = candidate.trim().split(/\s+/, 1)[0];
    return url !== undefined && url.length > 0 && isSafeUrl(url);
  });
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderAttrs(props: Record<string, unknown>): string {
  let out = '';
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    const name = ATTR_NAME_ALIASES[key] ?? key;
    const lowerName = name.toLowerCase();
    if (!ATTRIBUTE_NAME.test(name) || lowerName.startsWith('on') || lowerName === 'srcdoc') continue;
    if (URL_ATTRIBUTES.has(lowerName) && !isSafeUrlAttribute(lowerName, String(value))) continue;
    if (value === true) {
      out += ` ${name}`;
      continue;
    }
    out += ` ${name}="${escapeHtml(String(value))}"`;
  }
  return out;
}

export function isVoidTag(tag: string): boolean {
  return VOID_TAGS.has(tag);
}

export function openTag(node: ElementNode): string {
  assertSafeTag(node.tag);
  const attrs = renderAttrs(node.props);
  return isVoidTag(node.tag) ? `<${node.tag}${attrs}/>` : `<${node.tag}${attrs}>`;
}

export function closeTag(node: ElementNode): string {
  assertSafeTag(node.tag);
  return isVoidTag(node.tag) ? '' : `</${node.tag}>`;
}

function assertSafeTag(tag: string): void {
  if (!/^[A-Za-z][A-Za-z0-9._:-]*$/.test(tag) || /^(script|iframe|object|embed)$/i.test(tag)) {
    throw new Error(`unsafe or invalid HTML tag name: ${tag}`);
  }
}
