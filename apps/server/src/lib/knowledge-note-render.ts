import sharp from 'sharp';
import { KnowledgeNote, type NoteElement } from '../jobs/knowledge-note-contract';
import { renderFormula } from './content-render';
import { renderGraphic } from './teaching-graphic';
import { renderKnowledgeNote as renderLegacy } from './legacy-knowledge-note-render';

const colors = { ink:'#344137', green:'#617d55', amber:'#b5833e', muted:'#87927c', paper:'#faf8ef', sage:'#e8eedf', sand:'#f2e7cf' };
const xml = (s:string) => s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]!));
export const KNOWLEDGE_NOTE_RENDER_VERSION = 6;
type Piece = { svg:string; height:number };
/** Measure and paint one layout; the model never supplies a clipping rectangle. */
async function plainText(text:string,width:number,size=28,color:string=colors.ink,bold=false):Promise<Piece> {
  const result=await sharp({text:{text:`<span foreground="${color}">${xml(text)}</span>`,font:`PingFang SC ${bold?'Bold ':''}${size}`,dpi:72,width:Math.floor(width),wrap:'char',rgba:true,spacing:Math.round(size*.4)}}).png().toBuffer({resolveWithObject:true});
  return {svg:`<g><title>${xml(text)}</title><image width="${result.info.width}" height="${result.info.height}" href="data:image/png;base64,${result.data.toString('base64')}"/></g>`,height:result.info.height};
}
const move=(piece:Piece,x:number,y:number)=>`<g transform="translate(${x} ${y})">${piece.svg}</g>`;
async function text(source:string,width:number,size=28,color:string=colors.ink,bold=false):Promise<Piece> {
  if(!/\$|\\\(|\\\[/.test(source))return plainText(source,width,size,color,bold);
  const parts=source.split(/(\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([^\n]*?\\\)|\\\[[\s\S]*?\\\])/g).filter(Boolean);
  let svg='',x=0,y=0,lineHeight=size*1.5;
  for(const part of parts){
    const math=part.startsWith('$')||part.startsWith('\\(')||part.startsWith('\\[');
    if(math){
      const delimiter=part.startsWith('$$')||part.startsWith('\\')?2:1;
      const formula=await renderFormula(part.slice(delimiter,-delimiter));
      const scale=Math.min(size/18,width/formula.width),w=formula.width*scale,h=formula.height*scale;
      if(x+w>width&&x){y+=lineHeight;x=0;lineHeight=size*1.5;}
      svg+=`<image x="${x}" y="${y}" width="${w}" height="${h}" href="${formula.src}"/>`;x+=w+5;lineHeight=Math.max(lineHeight,h+10);
    }else{
      for(const char of part){
        if(char==='\n'){y+=lineHeight;x=0;lineHeight=size*1.5;continue;}
        if(/\s/.test(char)){x+=size*.35;continue;}
        const piece=await plainText(char,width,size,color,bold);
        const w=/\s/.test(char)?size*.35:(piece.svg.match(/width="([\d.]+)"/)?.[1]?Number(piece.svg.match(/width="([\d.]+)"/)![1]):size)+1;
        if(x+w>width&&x){y+=lineHeight;x=0;lineHeight=size*1.5;}
        if(char.trim())svg+=move(piece,x,y);x+=w;
      }
    }
  }
  return {svg:`<title>${xml(source)}</title>${svg}`,height:y+lineHeight};
}
async function elementPiece(element:NoteElement,width:number):Promise<Piece> {
  if(element.kind==='text')return text(element.text,width,40,element.emphasis==='caution'?colors.amber:colors.ink,element.emphasis==='key');
  if(element.kind==='formula') {
    const formula=await renderFormula(element.latex,true);
    const scale=Math.min(2.1,width/formula.width),height=formula.height*scale;
    return {svg:`<title>${xml(element.latex)}</title><image width="${formula.width*scale}" height="${height}" href="${formula.src}"/>`,height};
  }
  if(element.kind==='graphic') {
    const png=await renderGraphic(element.graphic),meta=await sharp(png).metadata(),height=width*meta.height!/meta.width!;
    return {svg:`<image width="${width}" height="${height}" href="data:image/png;base64,${png.toString('base64')}"/>`,height};
  }
  const across=element.direction==='across' && element.nodes.length<=3;
  const gap=60, nodeWidth=across?(width-gap*(element.nodes.length-1))/element.nodes.length:width;
  const nodes=await Promise.all(element.nodes.map(s=>text(s,nodeWidth-40,27,colors.ink,true)));
  const heights=nodes.map(n=>n.height+40),positions=nodes.map((_,i)=>({x:across?i*(nodeWidth+gap):0,y:across?0:heights.slice(0,i).reduce((a,b)=>a+b+gap,0)}));
  let svg='';
  for(const [i,node] of nodes.entries()){const p=positions[i]!;svg+=`<rect x="${p.x}" y="${p.y}" width="${nodeWidth}" height="${heights[i]}" rx="16" fill="${i%2?colors.sand:colors.sage}"/>`+move(node,p.x+20,p.y+20);}
  let extraY=across?Math.max(...heights):heights.reduce((a,b)=>a+b,0)+gap*(nodes.length-1);
  for(const link of element.links) {
    const from=positions[link.from]!,to=positions[link.to]!;
    const x1=across?from.x+nodeWidth:nodeWidth/2,y1=across?from.y+heights[link.from]!/2:from.y+heights[link.from]!;
    const x2=across?to.x:nodeWidth/2,y2=across?to.y+heights[link.to]!/2:to.y;
    if(link.connector!=='none') svg+=`<path d="M${x1} ${y1}L${x2} ${y2}" fill="none" stroke="${colors.green}" stroke-width="2.5" ${link.connector==='arrow'?'marker-end="url(#relation-arrow)"':''}/>`;
    if(link.label){const relation=await text(link.label,width,25,colors.green);svg+=move(relation,0,extraY+22);extraY+=relation.height+22;}
  }
  return {svg,height:extraY};
}

export async function renderKnowledgeNote(input:unknown):Promise<{png:Buffer;svg:string;width:number;height:number}> {
  // Existing published designs stay readable, but all new model output uses v2.
  if((input as {version?:number})?.version===1)return renderLegacy(input as never);
  const note=KnowledgeNote.parse(input),width=1440,margin=48,gap=24;
  let svg=`<defs><marker id="relation-arrow" markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto"><path d="M1 1L8 4.5L1 8" fill="none" stroke="${colors.green}" stroke-width="1.5"/></marker></defs><rect width="100%" height="100%" fill="${colors.paper}"/>`,y=32;
  for(const [content,size,color,bold] of [['LUMA  /  知识点手记',23,colors.muted,false],[note.title,60,colors.ink,true],[note.takeaway,38,colors.ink,false]] as const){const p=await text(content,width-margin*2,size,color,bold);svg+=move(p,margin,y);y+=p.height+24;}
  svg+=`<path d="M48 ${y}H1392" stroke="${colors.amber}" stroke-width="2"/>`;y+=28;
  async function panelPiece(panel:(typeof note.panels)[number],panelWidth:number,section:number):Promise<Piece> {
    let body='',py=22;
    const heading=await text(panel.title,panelWidth-112,40,colors.green,true);
    body+=`<circle cx="41" cy="${py+22}" r="22" fill="${colors.sand}"/>`;
    const number=await text(String(section).padStart(2,'0'),44,27,colors.amber,true);
    body+=move(number,24,py+2)+move(heading,80,py);py+=Math.max(44,heading.height)+28;
    for(const element of panel.elements){const piece=await elementPiece(element,panelWidth-48);body+=move(piece,24,py);py+=piece.height+24;}
    const height=py+4;
    const border=panel.frame==='open'?'':`<rect width="${panelWidth}" height="${height}" rx="18" fill="none" stroke="${panel.frame==='amber'?colors.amber:colors.green}" stroke-width="2"/>`;
    return {svg:border+body,height};
  }
  for(let i=0;i<note.panels.length;){
    if(note.panels[i]!.span==='full'){
      const piece=await panelPiece(note.panels[i]!,width-margin*2,i+1);
      svg+=move(piece,margin,y);y+=piece.height+gap;i++;continue;
    }
    // Fill two independent columns from actual content height. A short neighbour
    // never creates an empty fixed-height text box.
    let end=i;while(end<note.panels.length&&note.panels[end]!.span==='half')end++;
    if(end-i===1){const piece=await panelPiece(note.panels[i]!,width-margin*2,i+1);svg+=move(piece,margin,y);y+=piece.height+gap;i=end;continue;}
    const columnWidth=(width-margin*2-gap)/2,bottoms=[y,y];
    for(let index=i;index<end;index++){
      const column=bottoms[0]!<=bottoms[1]!?0:1;
      const piece=await panelPiece(note.panels[index]!,columnWidth,index+1);
      svg+=move(piece,margin+column*(columnWidth+gap),bottoms[column]!);
      bottoms[column]!+=piece.height+gap;
    }
    y=Math.max(...bottoms);i=end;
  }
  if(note.pitfall){const footer=await text(note.pitfall,width-margin*2,36,colors.amber);svg+=move(footer,margin,y+12);y+=footer.height+56;}
  else y+=32;
  const height=Math.ceil(y);svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${svg}</svg>`;
  return {png:await sharp(Buffer.from(svg),{limitInputPixels:64_000_000}).png().toBuffer(),svg,width,height};
}
