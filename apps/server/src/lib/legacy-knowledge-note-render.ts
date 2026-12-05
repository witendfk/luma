import sharp from 'sharp';
import { KnowledgeNote, type NoteElement } from '../jobs/legacy-knowledge-note-contract';
import { renderFormula } from './content-render';
import { renderGraphic } from './teaching-graphic';

const palette = { ink: '#344137', green: '#617d55', amber: '#b5833e', muted: '#87927c', paper: '#faf8ef', sage: '#e8eedf', sand: '#f2e7cf' };
const xml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]!));
const widthOf = (s: string, size: number) => [...s].reduce((n, c) => n + (/[^\x00-\xff]/.test(c) ? size : /[ilI.,:;'!| ]/.test(c) ? size * .32 : size * .64), 0);
export function noteLines(text: string, width: number, size: number): string[] {
  const rows: string[] = []; let row = '';
  for (const char of text) {
    if (char === '\n') { rows.push(row); row = ''; continue; }
    if (row && widthOf(row + char, size) > width) { rows.push(row); row = ''; }
    row += char;
  }
  if (row) rows.push(row); return rows;
}
// Changing this allows an old failed candidate one local redraw after a renderer fix.
export const KNOWLEDGE_NOTE_RENDER_VERSION = 3;

async function textSvg(text: string, x: number, y: number, width: number, height: number, size: number, color: string, bold = false) {
  // Measure and draw the same Pango layout. Character-count estimates mismeasure
  // minus signs/mixed formulas and charge trailing line spacing to single labels.
  // No height/auto-fit is supplied: font size remains fixed and overflow is rejected.
  const rendered = await sharp({ text: { text: `<span foreground="${color}">${xml(text)}</span>`,
    font: `PingFang SC ${bold ? 'Bold ' : ''}${size}`, dpi: 72, width: Math.floor(width),
    wrap: 'char', rgba: true, spacing: Math.round(size * .4) } }).png().toBuffer({ resolveWithObject: true });
  if (rendered.info.height > height || rendered.info.width > width) throw new Error(`手记标注空间不足：${text.slice(0,18)}；需高度${rendered.info.height}，实际${height}；相同宽度和字号请将高度设为至少${rendered.info.height + 8}，并相应调整周围布局，不缩字或裁字`);
  return `<g><title>${xml(text)}</title><image x="${x}" y="${y}" width="${rendered.info.width}" height="${rendered.info.height}" href="data:image/png;base64,${rendered.data.toString('base64')}"/></g>`;
}
const iconPaths: Record<Extract<NoteElement, { kind: 'icon' }>['name'], string> = {
  station: '<path d="M15 88V43L50 12 85 43V88M12 43H88M27 88V55H73V88M5 89H95M42 55V88M58 55V88"/><path d="M34 31H66"/>',
  flag: '<path d="M25 93V12M27 13Q50 1 76 15L66 45Q49 34 28 45M12 94H42"/>',
  lightbulb: '<path d="M33 67Q13 47 29 25Q50 1 73 26Q87 47 67 67L64 79H37ZM39 87H62M44 94H57M43 67V49L36 42M57 67V49L64 42M8 43H0M92 43H100M17 12L10 5M83 12L90 5"/>',
  warning: '<path d="M50 9L94 88Q96 93 89 93H11Q4 93 8 86L46 11Q49 5 53 11M50 35V61M49 74H51"/>',
  pencil: '<path d="M17 82L25 61 74 12Q79 7 88 17Q93 22 88 28L39 77ZM25 61L39 77M68 18L82 33M17 82L9 90 28 85"/>',
  eye: '<path d="M5 50Q48 1 95 50Q51 98 5 50M50 31A19 19 0 1 1 49.9 31M49 42A8 8 0 1 1 48.9 42"/>',
  book: '<path d="M50 24Q28 11 9 17V81Q30 74 50 86Q70 74 91 81V17Q72 11 50 24V86M20 32L40 35M20 46L40 49M60 35L80 32M60 49L80 46"/>',
  student: '<path d="M38 36Q23 32 26 19Q29 4 44 8Q60 9 56 27Q52 39 38 36M27 14Q37 18 53 10M35 40Q19 45 16 70L12 89M37 43L45 64 70 69M27 61L31 80H67M58 79L73 48H95L80 82H45M10 91H95"/>',
  steps: '<path d="M8 88H30V64H52V40H74V16H95M15 63L75 3M61 3H75V17"/>',
};

/** No model markup is executed: only validated coordinates, escaped text, local MathJax and linework. */
export async function renderKnowledgeNote(input: KnowledgeNote): Promise<{ png: Buffer; svg: string; width: number; height: number }> {
  const note = KnowledgeNote.parse(input);
  let content = `<rect width="${note.width}" height="${note.height}" fill="${palette.paper}"/>`;
  content += '<defs><pattern id="paper" width="28" height="28" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r=".65" fill="#d8d0ba" opacity=".25"/></pattern>';
  for (const [name, color] of Object.entries(palette)) content += `<marker id="arrow-${name}" markerWidth="12" markerHeight="12" refX="9" refY="5" orient="auto" markerUnits="userSpaceOnUse"><path d="M1 1L9 5L1 9" fill="none" stroke="${color}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></marker>`;
  content += `</defs><rect width="${note.width}" height="${note.height}" fill="url(#paper)"/>`;
  content += await textSvg('LUMA  /  知识点手记', 48, 27, 800, 40, 23, palette.muted);
  content += await textSvg(note.title, 48, 76, note.width - 96, 86, 50, palette.ink, true);
  content += `<path d="M48 224 Q${note.width/2} 221 ${note.width-48} 225" fill="none" stroke="${palette.amber}" stroke-width="2"/>`;
  content += await textSvg(note.takeaway, 52, 161, note.width - 104, 66, 27, palette.ink);
  for (const [i, panel] of note.panels.entries()) {
    let body = '';
    if (panel.frame !== 'open') body += `<rect x="1" y="1" width="${panel.w-2}" height="${panel.h-2}" rx="16" fill="none" stroke="${palette[panel.frame]}" stroke-width="2"/>`;
    body += `<circle cx="32" cy="30" r="18" fill="${palette.sand}"/>` + await textSvg(String(i+1).padStart(2,'0'),20,14,32,35,23,palette.amber,true);
    body += await textSvg(panel.title, 62, 12, panel.w - 90, 48, 29, palette.green, true);
    // Background shapes first, strokes next, labels last, regardless of model ordering.
    for (const element of [...panel.elements].sort((a,b) => rank(a.kind) - rank(b.kind))) {
      const e = element;
      if (e.kind === 'shape') {
        const attrs = `stroke="${palette[e.color]}" fill="${palette[e.fill]}" stroke-width="2.4" ${e.dashed ? 'stroke-dasharray="7 6"' : ''}`;
        body += e.shape === 'ellipse' ? `<ellipse cx="${e.x+e.w/2}" cy="${e.y+e.h/2}" rx="${e.w/2}" ry="${e.h/2}" ${attrs}/>`
          : `<rect x="${e.x}" y="${e.y}" width="${e.w}" height="${e.h}" rx="12" ${attrs}/>`;
      } else if (e.kind === 'stroke') body += `<polyline points="${e.points.map((p) => p.join(',')).join(' ')}" fill="none" stroke="${palette[e.color]}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" ${e.arrow ? `marker-end="url(#arrow-${e.color})"` : ''} ${e.dashed ? 'stroke-dasharray="8 7"' : ''}/>`;
      else if (e.kind === 'icon') body += `<g transform="translate(${e.x} ${e.y}) scale(${e.w/100} ${e.h/100})" fill="none" stroke="${palette[e.color]}" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round">${iconPaths[e.name]}</g>`;
      else if (e.kind === 'text') body += await textSvg(e.text,e.x,e.y,e.w,e.h,e.size,palette[e.color],e.bold);
      else if (e.kind === 'graphic') {
        const png = await renderGraphic(e.graphic), metadata = await sharp(png).metadata();
        const scale = Math.min(e.w / metadata.width!, e.h / metadata.height!);
        // renderGraphic rasterizes at 2x density; half the bitmap is its logical size.
        if (scale < .5) throw new Error('手记数学图区域过小：须保留640像素宽及图示原始比例');
        body += `<image x="${e.x}" y="${e.y}" width="${metadata.width! * scale}" height="${metadata.height! * scale}" href="data:image/png;base64,${png.toString('base64')}"/>`;
      } else {
        const formula = await renderFormula(e.latex, true);
        const scale = Math.min(e.w/formula.width,e.h/formula.height,2.2);
        if (scale < .95) throw new Error(`手记公式空间不足：${e.latex.slice(0,30)}；请扩大公式区域`);
        body += `<image x="${e.x}" y="${e.y+(e.h-formula.height*scale)/2}" width="${formula.width*scale}" height="${formula.height*scale}" href="${formula.src}"/>`;
      }
    }
    content += `<g transform="translate(${panel.x} ${panel.y})">${body}</g>`;
  }
  const footerY=note.height-106;
  content += `<path d="M48 ${footerY-12}H${note.width-48}" stroke="#d9d6c7" stroke-width="1.5"/>`;
  content += await textSvg('易错提醒',50,footerY,150,50,26,palette.amber,true);
  content += await textSvg(note.pitfall,202,footerY,note.width-252,88,26,palette.ink);
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${note.width}" height="${note.height}" viewBox="0 0 ${note.width} ${note.height}"><g font-family="PingFang SC,Noto Sans CJK SC,Heiti SC,sans-serif">${content}</g></svg>`;
  return { png: await sharp(Buffer.from(svg),{limitInputPixels:4_000_000}).png().toBuffer(), svg, width:note.width,height:note.height };
}
function rank(kind: NoteElement['kind']) { return kind === 'shape' ? 0 : kind === 'stroke' ? 1 : kind === 'icon' ? 2 : 3; }
