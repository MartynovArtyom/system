/**
 * Очистка SVG-логотипа перед сохранением (карточка 1.6): документ пересобирается только из разрешённых
 * элементов и атрибутов. Скрипты, обработчики событий, внешние ссылки, foreignObject, стили с url() наружу
 * отбрасываются. DOCTYPE, сущности и CDATA — отказ целиком (null). Второй рубеж — отдача логотипа
 * с CSP `default-src 'none'; sandbox` (app.ts).
 */
const ELEMENTS = new Set([
  'svg', 'g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'defs',
  'lineargradient', 'radialgradient', 'stop', 'title', 'desc', 'clippath', 'mask', 'use', 'symbol',
]);
// Неразрешённый элемент (script, style, foreignObject, image, a, animate…) выбрасывается вместе со всем содержимым.
const ATTRIBUTES = new Set([
  'xmlns', 'xmlns:xlink', 'version', 'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
  'd', 'points', 'transform', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'opacity', 'clip-path', 'clip-rule', 'mask',
  'id', 'class', 'offset', 'stop-color', 'stop-opacity', 'gradientunits', 'gradienttransform', 'spreadmethod', 'fx', 'fy',
  'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'letter-spacing', 'dx', 'dy',
  'preserveaspectratio', 'style', 'href', 'xlink:href', 'role', 'aria-label', 'aria-hidden', 'focusable', 'display', 'visibility',
  'clippathunits', 'maskunits', 'maskcontentunits',
]);
const SAFE_STYLE = /^[a-z0-9\s:;#.,%()'"-]*$/i;

function safeValue(name: string, value: string): boolean {
  const v = value.trim();
  if (name === 'href' || name === 'xlink:href') return /^#[A-Za-z_][\w.-]*$/.test(v);
  if (/javascript:|data:|vbscript:|expression\(|@import|&#|\\/i.test(v)) return false;
  // url() — только на свои фрагменты: url(#id).
  for (const m of v.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) if (!(m[2] ?? '').startsWith('#')) return false;
  if (name === 'style') return SAFE_STYLE.test(v);
  return true;
}

const escapeAttr = (v: string): string => v.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
const escapeText = (v: string): string => v.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const ENTITY = /&(?:amp|lt|gt|quot|apos|#\d{1,6}|#x[0-9a-f]{1,6});/gi;
function decodeText(v: string): string {
  return v.replace(ENTITY, (e) => {
    const k = e.slice(1, -1).toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    const code = k.startsWith('#x') ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
  });
}

export function sanitizeSvg(input: string): string | null {
  if (/<!DOCTYPE|<!ENTITY|<!\[CDATA\[/i.test(input)) return null;
  const src = input.replace(/^\uFEFF/, '').replace(/<\?xml[^>]*\?>/i, '').replace(/<!--[\s\S]*?-->/g, '');
  if (/<\?/.test(src)) return null;

  const out: string[] = [];
  const stack: string[] = [];
  let dropDepth = 0;
  let sawSvg = false;
  const token = /<\/?([A-Za-z][\w:.-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)|(<)/g;
  for (const m of src.matchAll(token)) {
    const [whole, rawName, rawAttrs = '', selfClose, text, stray] = m;
    if (stray !== undefined) return null;
    if (text !== undefined) {
      if (dropDepth === 0 && stack.length > 0) out.push(escapeText(decodeText(text)));
      continue;
    }
    // SVG чувствителен к регистру (viewBox, linearGradient): сравниваем строчными, выводим как было.
    const tag = rawName ?? '';
    const name = tag.toLowerCase();
    const closing = whole.startsWith('</');
    if (closing) {
      if (dropDepth > 0) {
        dropDepth--;
        continue;
      }
      if (stack.at(-1) === tag) {
        stack.pop();
        out.push(`</${tag}>`);
      }
      continue;
    }
    const allowed = ELEMENTS.has(name);
    if (dropDepth > 0 || !allowed) {
      if (!selfClose) dropDepth++;
      continue;
    }
    if (name === 'svg') sawSvg = true;
    const attrs: string[] = [];
    for (const a of rawAttrs.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const original = a[1] ?? '';
      const an = original.toLowerCase();
      const av = decodeText(a[2] ?? a[3] ?? a[4] ?? '');
      if (an.startsWith('on') || !ATTRIBUTES.has(an) || !safeValue(an, av)) continue;
      if ((an === 'xmlns' && av !== 'http://www.w3.org/2000/svg') || (an === 'xmlns:xlink' && av !== 'http://www.w3.org/1999/xlink')) continue;
      attrs.push(` ${original}="${escapeAttr(av)}"`);
    }
    if (name === 'svg' && !attrs.some((a) => a.startsWith(' xmlns='))) attrs.unshift(' xmlns="http://www.w3.org/2000/svg"');
    if (selfClose) out.push(`<${tag}${attrs.join('')}/>`);
    else {
      stack.push(tag);
      out.push(`<${tag}${attrs.join('')}>`);
    }
  }
  if (!sawSvg || !out[0]?.startsWith('<svg')) return null;
  while (stack.length > 0) out.push(`</${stack.pop()}>`);
  return out.join('');
}
