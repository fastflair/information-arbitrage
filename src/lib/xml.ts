/** Just enough XML for SEC ownership documents, Atom feeds and the House FD index (no DTDs, no namespaces needed). */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export const decode = (s: string) =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
      e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e] ?? m);

/** Every <tag ...>inner</tag> block (non-nested use: blocks of the same tag must not nest). */
export function blocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  return [...xml.matchAll(re)].map((m) => m[1]);
}

/** Inner text of the first <tag>; empty string when absent or self-closing. */
export function text(xml: string, tag: string): string {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? decode(m[1].replace(/<[^>]+>/g, '')).trim() : '';
}

/** SEC wraps most values as <tag><value>x</value></tag>. */
export function value(xml: string, tag: string): string {
  const b = blocks(xml, tag)[0];
  if (b === undefined) return '';
  return b.includes('<value') ? text(b, 'value') : decode(b.replace(/<[^>]+>/g, '')).trim();
}

/** Attribute of the first <tag ...attr="x">. */
export function attr(xml: string, tag: string, name: string): string {
  const m = new RegExp(`<${tag}\\s[^>]*\\b${name}="([^"]*)"`).exec(xml);
  return m ? decode(m[1]) : '';
}

export const truthy = (s: string) => s === '1' || s.toLowerCase() === 'true';
