import { describe, expect, it } from 'vitest';
import { sanitizeSvg } from './svg.js';

describe('очистка SVG-логотипа', () => {
  it('оставляет обычный логотип', () => {
    const out = sanitizeSvg('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#1f6f5c"/></svg>');
    expect(out).toBe('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#1f6f5c"/></svg>');
  });

  it('выбрасывает скрипты, обработчики, внешние ссылки и foreignObject', () => {
    const out = sanitizeSvg(
      '<svg onload="alert(1)"><script>alert(2)</script><foreignObject><iframe src="https://x"></iframe></foreignObject>' +
        '<use href="https://evil/x.svg#a"/><use xlink:href="#ok"/><a href="javascript:alert(3)"><text>t</text></a>' +
        '<rect style="fill:url(https://evil/p)" fill="url(#g)"/><image href="https://x/y.png"/></svg>',
    );
    expect(out).not.toBeNull();
    expect(out).not.toMatch(/script|onload|alert|foreignobject|iframe|evil|javascript|image/i);
    expect(out).toContain('<use xlink:href="#ok"/>');
    expect(out).toContain('fill="url(#g)"');
  });

  it('DOCTYPE, сущности, CDATA и не-SVG — отказ', () => {
    expect(sanitizeSvg('<!DOCTYPE svg [<!ENTITY x "y">]><svg/>')).toBeNull();
    expect(sanitizeSvg('<svg><![CDATA[x]]></svg>')).toBeNull();
    expect(sanitizeSvg('<html><body/></html>')).toBeNull();
    expect(sanitizeSvg('<svg><<script>a</script></svg>')).toBeNull();
  });

  it('экранирует текст и значения атрибутов', () => {
    const out = sanitizeSvg('<svg><text x="1&quot; onclick=&quot;x">a &lt;b&gt;</text></svg>');
    expect(out).toContain('x="1&quot; onclick=&quot;x"');
    expect(out).toContain('a &lt;b&gt;');
  });
});
