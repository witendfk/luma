/** Offline rendering fixture. Never inserted into student records or returned as generated teaching. */
export const intervalNote = {
  version: 1, width: 1440, height: 1200, title: '为什么是 n−1 次？',
  takeaway: '项是站点，公差是一步；起点已经在脚下，不用再走一次。',
  panels: [
    { id: 'journey', x: 40, y: 240, w: 820, h: 800, title: '沿着站点，数一数路段', frame: 'open',
      meaning: '5个站点只连接4段路，每一段表示加一次公差，起点不计作增加。', elements: [
        ...[45, 200, 355, 510, 665].map((x,i) => ({ kind: 'icon', x, y: 110, w: 90, h: 100, name: 'station', color: i===0?'green':'muted' })),
        ...[45, 200, 355, 510, 665].map((x,i) => ({ kind: 'text', x:x+12, y:220, w:86, h:50, text:['a₁','a₂','a₃','a₄','a₅'][i], size:32, bold:true, color:'green' })),
        ...[0,1,2,3].map(i => ({ kind:'stroke', points:[[135+i*155,160],[193+i*155,160]],color:'amber',arrow:true })),
        ...[0,1,2,3].map(i => ({ kind:'text',x:137+i*155,y:105,w:60,h:45,text:'+d',size:25,color:'amber' })),
        {kind:'text',x:40,y:280,w:720,h:65,text:'从第1项到第5项：5个站点 · 4段路',size:30,bold:true},
        {kind:'stroke',points:[[88,355],[88,375],[709,375],[709,355]],color:'amber'},
        {kind:'text',x:180,y:395,w:470,h:50,text:'每跨过一段，才加一次公差',size:28,color:'amber'},
        {kind:'shape',x:40,y:495,w:730,h:120,shape:'rect',fill:'sage',color:'green'},
        {kind:'formula',x:90,y:516,w:630,h:78,latex:'a_n=\\underbrace{a_1}_{\\text{起点}}+\\underbrace{(n-1)d}_{\\text{走过的路}}'},
        {kind:'icon',x:45,y:664,w:76,h:80,name:'student',color:'green'},
        {kind:'text',x:150,y:658,w:580,h:92,text:'想清楚的关键：不是数“有几项”，而是数“从首项出发走了几步”。',size:28},
      ] },
    {id:'compare',x:880,y:240,w:520,h:350,title:'两个“数”，别混在一起',frame:'amber',
      meaning:'节点数量与相邻间隔数量的对照，区别项数和增加次数。',elements:[
        {kind:'shape',x:32,y:92,w:110,h:78,shape:'ellipse',fill:'sage',color:'green'},
        {kind:'text',x:66,y:100,w:60,h:52,text:'5',size:36,bold:true,color:'green'},
        {kind:'text',x:170,y:98,w:300,h:76,text:'数站点 → 项的个数',size:28},
        {kind:'shape',x:32,y:207,w:110,h:78,shape:'ellipse',fill:'sand',color:'amber'},
        {kind:'text',x:66,y:215,w:60,h:52,text:'4',size:36,bold:true,color:'amber'},
        {kind:'text',x:170,y:211,w:300,h:80,text:'数路段 → 加d的次数',size:28},
      ]},
    {id:'start',x:880,y:612,w:520,h:428,title:'回到起点，就不会多算',frame:'green',
      meaning:'站在首项时还未增加公差，用n=1检验公式边界。',elements:[
        {kind:'icon',x:35,y:95,w:95,h:120,name:'flag',color:'amber'},
        {kind:'shape',x:165,y:100,w:130,h:110,shape:'ellipse',fill:'sage',color:'green'},
        {kind:'text',x:195,y:118,w:75,h:58,text:'0步',size:30,bold:true,color:'green'},
        {kind:'text',x:320,y:112,w:150,h:95,text:'站在a₁\n还没出发',size:27},
        {kind:'formula',x:40,y:247,w:420,h:60,latex:'n=1\\quad\\Rightarrow\\quad(n-1)d=0'},
        {kind:'text',x:40,y:332,w:430,h:70,text:'首项就是起点，不应再加一次d。',size:27},
      ]},
  ], pitfall:'把n项误当成n次增加，会把起点也算成一步，多加一个d。',
};

export const flowNote = {
  version: 2, title: '和固定时的乘积', takeaway: '条件、推理和取等相互对应。', pitfall: '上界与能取到的最大值要区分。',
  panels: [
    { id: 'relation', title: '看清关系', meaning: '理解和固定时两个量的变化', span: 'half', frame: 'green', elements: [
      {kind:'relationship',direction:'down',nodes:['和固定','乘积有上界'],links:[{from:0,to:1,label:'基本不等式'}]},
      {kind:'formula',latex:'a+b\\ge2\\sqrt{ab}'},
    ]},
    { id: 'equal', title: '等号条件', meaning: '两项相等并满足原条件', span: 'half', frame: 'amber', elements: [
      {kind:'text',text:'还需验证两项相等时满足原条件。',emphasis:'key'},
      {kind:'formula',latex:'a=b'},
    ]},
  ],
};
