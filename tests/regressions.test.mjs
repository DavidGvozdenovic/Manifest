import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const bundle = await build({entryPoints:['packages/figma-plugin/src/serialize.ts'],bundle:true,write:false,platform:'node',format:'esm'});
const { serializeSelection, parsePath, splitGlyphs, inkBox, autoLineHeight } = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
globalThis.figma = {mixed: Symbol(),root:{name:'Regression'},currentPage:{name:'Tests'},loadFontAsync:async()=>{}};
const options={colorMode:'RGB',trimboxFromSlice:true,bleedMm:0,paperFormat:'auto',ppi:300,embedImages:true};
const identity=[[1,0,0],[0,1,0]];
function shape(id,m=identity){return {id,name:id,type:'RECTANGLE',visible:true,locked:false,opacity:1,blendMode:'NORMAL',absoluteTransform:m,width:20,height:10,fills:[],strokes:[],effects:[],topLeftRadius:0,topRightRadius:0,bottomRightRadius:0,bottomLeftRadius:0,fillGeometry:[{data:'M 0 0 L 20 0 L 20 10 L 0 10 Z',windingRule:'NONZERO'}]};}
function frame(children=[],m=identity){return {...shape('Frame',m),type:'FRAME',width:100,height:200,clipsContent:true,children};}
test('text with blur stays editable even with legacy image settings', async () => {
  const text = { ...shape('Čorbe'), type: 'TEXT', characters: 'Čorbe',
    effects: [{ type: 'LAYER_BLUR', visible: true }], getStyledTextSegments: () => [] };
  const { doc, assets } = await serializeSelection([frame([text])], { ...options, preserveText: true });
  assert.equal(doc.artboards[0].children[0].type, 'text');
  assert.equal(doc.artboards[0].children[0].characters, 'Čorbe');
  assert.equal(assets.length, 0);
});
test('90-degree frames keep the size you see and upright children stay upright',async()=>{
 const upright={...shape('Upright',[[1,0,400],[0,1,620]])};
 const turned=shape('Turned',[[0,-1,490],[1,0,620]]);
 const root=frame([upright,turned],[[0,-1,500],[1,0,600]]);
 const {doc}=await serializeSelection([root],options);
 assert.deepEqual(doc.artboards[0].rect,{x:0,y:0,w:200,h:100});
 assert.equal(doc.artboards[0].children[0].type,'rect');
 assert.deepEqual(doc.artboards[0].children[0].rect,{x:100,y:20,w:20,h:10});
 assert.equal(doc.artboards[0].children[1].type,'path');
});
test('sibling masks form separate scopes and preserve intersections',async()=>{
 const a={...shape('Mask A'),isMask:true,maskType:'VECTOR'};
 const b={...shape('Mask B'),isMask:true,maskType:'VECTOR'};
 const {doc}=await serializeSelection([frame([a,shape('A content'),b,shape('B content')])],options);
 const groups=doc.artboards[0].children;
 assert.equal(groups.length,2); assert.equal(groups[0].type,'group');
 assert.equal(groups[0].children[0].name,'A content'); assert.equal(groups[1].children[0].name,'B content');
});
test('a solid clipped to dot geometry is drawn as those dots',async()=>{
 const mask={...shape('clip-path-dot-color'),isMask:true,maskType:'VECTOR'};
 const ink={...shape('Ink'),fills:[{type:'SOLID',color:{r:0,g:0,b:0},opacity:1}]};
 const qr={...shape('Clip path group'),type:'GROUP',children:[mask,ink]};
 const {doc}=await serializeSelection([frame([shape('Background'),qr])],options);
 const dots=doc.artboards[0].children[1].children[0];
 assert.equal(doc.artboards[0].children[0].name,'Background');
 assert.equal(dots.type,'path');
 assert.equal(dots.fills.length,1);
 assert.equal(dots.fills[0].color.r,0);
});
test('a mask over two shapes stays a clip group',async()=>{
 const mask={...shape('Mask'),isMask:true,maskType:'VECTOR'};
 const a={...shape('A'),fills:[{type:'SOLID',color:{r:0,g:0,b:0},opacity:1}]};
 const b={...shape('B'),fills:[{type:'SOLID',color:{r:1,g:0,b:0},opacity:1}]};
 const {doc}=await serializeSelection([frame([mask,a,b])],options);
 assert.equal(doc.artboards[0].children[0].type,'group');
 assert.equal(doc.artboards[0].children[0].children.length,2);
});
test('hidden masks do not hide their siblings',async()=>{
 const {doc}=await serializeSelection([frame([{...shape('Hidden'),visible:false,isMask:true},shape('Visible')])],options);
 assert.equal(doc.artboards[0].children.length,1); assert.equal(doc.artboards[0].children[0].name,'Visible');
});
test('gradient stop alpha excludes paint opacity (applied once by builder)',async()=>{
 const n=shape('Gradient'); n.fills=[{type:'GRADIENT_LINEAR',opacity:.5,gradientTransform:identity,gradientStops:[{position:0,color:{r:0,g:0,b:0,a:.5}},{position:1,color:{r:1,g:1,b:1,a:1}}]}];
 const {doc}=await serializeSelection([frame([n])],options);
 const fill=doc.artboards[0].children[0].fills[0];assert.equal(fill.opacity,.5);assert.equal(fill.stops[0].opacity,.5);
});
test('quadratic curves preserve closing tangent',()=>{
 const result=parsePath('M 0 0 Q 10 20 20 0 L 0 0 Z',(x,y)=>[x,y]);
 assert.equal(result[0].closed,true);assert.equal(result[0].points.length,2);assert.ok(Math.abs(result[0].points[0][4]-20/3)<1e-8);
});
test('metro routes keep their rendered bends and interchange borders sit outside the child clip', async () => {
  const paint = { type: 'SOLID', color: { r: 0.1, g: 0.1, b: 0.2 } };
  const outline = [{ data: 'M 0 0 L 10 0 Q 15 0 15 5 L 15 10 L 12 10 L 12 5 Q 12 3 10 3 L 0 3 Z', windingRule: 'NONZERO' }];
  const route = { ...shape('Route'), type: 'VECTOR', strokes: [paint], strokeGeometry: outline,
    strokeWeight: 3, strokeAlign: 'CENTER', dashPattern: [], cornerRadius: 4,
    vectorPaths: [{ data: 'M 0 1 L 14 1 L 14 10', windingRule: 'NONE' }] };
  const interchange = { ...frame([shape('Station dots')]), strokes: [paint], strokeWeight: 2,
    strokeAlign: 'OUTSIDE', dashPattern: [], strokeGeometry: shape('Border').fillGeometry };
  const { doc } = await serializeSelection([frame([route, interchange])], options);
  const [track, station] = doc.artboards[0].children;
  const path = track.geometry[0].subpaths[0];
  assert.equal(path.closed, false);
  assert.equal(track.strokes[0].weight, 3);
  assert.equal(track.fills.length, 0);
  assert.equal(path.points.length, 4);
  assert.ok(Math.abs(path.points[1][0]-10)<1e-8 && Math.abs(path.points[2][1]-5)<1e-8);
  assert.equal(station.children[0].frame.clip, true);
  assert.equal(station.children[0].children[0].name, 'Station dots');
  assert.equal(station.children[1].strokes[0].weight, 2);
  assert.equal(station.children[1].rect.x, -1);
});
test('a gradient stroke and editable curved caption survive export', async () => {
  const curve = { ...shape('Ribbon'), type: 'VECTOR', strokeGeometry: shape('Band').fillGeometry,
    strokes: [{ type: 'GRADIENT_LINEAR', gradientTransform: identity,
      gradientStops: [{ position: 0, color: { r: 0, g: 1, b: 1, a: 1 } },
        { position: 1, color: { r: 1, g: 1, b: 1, a: 1 } }] }] };
  const caption = { ...shape('Caption'), type: 'TEXT_PATH', characters: 'BEZ BOČNIH DRŠKI',
    vectorPaths: [{ data: 'M 0 20 C 10 0 20 0 30 20', windingRule: 'NONE' }],
    textPathStartData: { segment: 0, position: .15 }, getStyledTextSegments: () => [] };
  const { doc } = await serializeSelection([frame([curve, caption])], options);
  const [band, text] = doc.artboards[0].children;
  assert.equal(band.fills[0].type, 'linear');
  assert.equal(band.geometry[0].subpaths[0].closed, true);
  assert.equal(text.type, 'text');
  assert.equal(text.textPath.start, .15);
  assert.equal(text.textPath.curve.points.length, 2);
});
test('a filled station circle keeps its stroke on the same path at its Figma width', async () => {
  const paint = {type:'SOLID', color:{r:1,g:1,b:1}};
  for (const [align, firstX] of [['INSIDE', 0.19], ['CENTER', 0], ['OUTSIDE', -0.19]]) {
    const circle = {...shape('Station'), type:'ELLIPSE', width:10, height:10,
      arcData:{startingAngle:0, endingAngle:2*Math.PI, innerRadius:0}, strokeWeight:0.38,
      strokeAlign:align, dashPattern:[], strokes:[paint], fills:[paint],
      fillGeometry:[{data:'M 0 5 C 0 2 2 0 5 0 C 8 0 10 2 10 5 C 10 8 8 10 5 10 C 2 10 0 8 0 5 Z', windingRule:'NONZERO'}],
      strokeGeometry:shape('Former outline').fillGeometry};
    const {doc} = await serializeSelection([frame([circle])], options);
    const station = doc.artboards[0].children[0];
    assert.equal(station.type,'path');
    assert.equal(station.fills.length,1);
    assert.equal(station.strokes[0].weight,0.38);
    assert.equal(station.geometry[0].subpaths[0].points[0][0],firstX);
  }
});
const box = (x, y, w, h) => `M ${x} ${y} L ${x+w} ${y} L ${x+w} ${y+h} L ${x} ${y+h} Z`;
const ink = (r, g, b) => [{ type: 'SOLID', visible: true, color: { r, g, b } }];
function textNode(parts, extra = {}) {
  let at = 0;
  const segs = parts.map(([characters, fills, textDecoration = 'NONE']) => {
    const start = at; at += characters.length;
    return { characters, start, end: at, fills, fillStyleId: '', textDecoration, textCase: 'ORIGINAL', fontSize: 10,
      fontName: { family: 'Not Installed', style: 'Bold' }, letterSpacing: { unit: 'PIXELS', value: 0 }, lineHeight: { unit: 'AUTO' } };
  });
  const characters = parts.map((p) => p[0]).join('');
  const items = extra.items ?? [{ characters, start: 0, end: at, listOptions: { type: 'NONE' }, indentation: 0 }];
  return { ...shape('Text'), type: 'TEXT', characters, dashPattern: [], textAutoResize: 'HEIGHT', paragraphSpacing: 0,
    getStyledTextSegments: (f) => f.includes('listOptions') ? items : segs, ...extra };
}
test('outlined text uses Figma letter shapes and never names a font', async () => {
  // Order from Figma: one entry per fill (the blank run has none), then the underline.
  const text = textNode([['A', ink(1, 0, 0)], [' ', ink(0, 1, 0)], ['B', ink(0, 0, 1), 'UNDERLINE'], ['C', ink(1, 0, 0)]], {
    fillGeometry: [box(0, 0, 4, 8) + ' ' + box(1, 1, 2, 2) + ' ' + box(20, 0, 4, 8), box(10, 0, 4, 8), box(10, 9, 4, 1)]
      .map((data) => ({ data, windingRule: 'NONZERO' })) });
  const { doc } = await serializeSelection([frame([text])], { ...options, outlineText: true });
  const group = doc.artboards[0].children[0];
  assert.equal(group.type, 'group');
  assert.equal(JSON.stringify(doc).includes('Not Installed'), false);
  // A keeps its counter, C is a separate letter; B and its underline are blue.
  assert.deepEqual(group.children.map((c) => [c.geometry[0].subpaths.length, c.fills[0].color.r, c.fills[0].color.b]),
    [[2, 1, 0], [1, 1, 0], [1, 0, 1], [1, 0, 1]]);
});
test('an outside stroke on text is a halo behind clean letters', async () => {
  const text = textNode([['A', ink(0, 0, 0)]], { fillGeometry: [{ data: box(0, 0, 4, 8), windingRule: 'NONZERO' }],
    strokes: ink(1, 1, 1), strokeWeight: 0.4, strokeAlign: 'OUTSIDE' });
  const [halo, letter] = (await serializeSelection([frame([text])], { ...options, outlineText: true })).doc.artboards[0].children[0].children;
  assert.deepEqual([halo.fills.length, halo.strokes[0].weight, halo.strokes[0].align], [0, 0.8, 'CENTER']);
  assert.deepEqual([letter.fills.length, letter.strokes.length], [1, 0]);
  const live = (await serializeSelection([frame([text])], options)).doc.artboards[0].children[0];
  assert.equal(live.strokes[0].weight, 0.4);
});
test('editable text carries outlines for missing fonts', async () => {
  const text = textNode([['A', ink(0, 0, 0), 'UNDERLINE']], { fillGeometry: [box(1, 2, 4, 8), box(0, 12, 9, 1)].map((data) => ({ data, windingRule: 'NONZERO' })) });
  const live = (await serializeSelection([frame([text])], options)).doc.artboards[0].children[0];
  assert.equal(live.type, 'text');
  assert.deepEqual(live.ink, { x: 1, y: 2, w: 4, h: 8 });
  assert.deepEqual(live.outlines.map((o) => [o.run, JSON.parse(o.geometry).length]), [[0, 1], [0, 1]]);
});
test('list markers are written into the text and style ranges move with them', async () => {
  const items = [['Hi\n', 'NONE', 0], ['One\n', 'ORDERED', 1], ['In\n', 'ORDERED', 2], ['Two', 'ORDERED', 1]];
  let at = 0;
  const text = textNode([['Hi\nOn', ink(0, 0, 0)], ['e\nIn\nTwo', ink(1, 0, 0)]], { fillGeometry: [],
    items: items.map(([characters, type, indentation]) => { const start = at; at += characters.length; return { characters, start, end: at, listOptions: { type }, indentation }; }) });
  const live = (await serializeSelection([frame([text])], options)).doc.artboards[0].children[0];
  assert.equal(live.characters, 'Hi\n1.\tOne\na.\tIn\n2.\tTwo');
  assert.deepEqual(live.runs.map((r) => live.characters.slice(r.start, r.end)), ['Hi\n1.\tOn', 'e\na.\tIn\n2.\tTwo']);
  assert.deepEqual(live.lists.map((l) => l.indent), [0, 15, 30, 15]);
});
test('auto line height is read from the baselines of the letters', async () => {
  const lines = [0, 11, 22, 38].flatMap((y) => [box(0, y, 4, 8), box(6, y, 4, 8), box(12, y, 4, 8.1), box(18, y, 4, 10)]);
  const same = (x, y) => [x, y];
  const letters = splitGlyphs({ evenodd: false, subpaths: parsePath(lines.join(' '), same) });
  assert.equal(autoLineHeight(letters, 9), 11);
  assert.equal(autoLineHeight(letters.slice(0, 4), 9), undefined);
  const text = textNode([['Abcd', ink(0, 0, 0)]], { fillGeometry: [{ data: lines.join(' '), windingRule: 'NONZERO' }] });
  assert.equal((await serializeSelection([frame([text])], options)).doc.artboards[0].children[0].runs[0].lineHeight, 11);
});
test('letters split apart only when their boxes are separate, and ink ignores control points', () => {
  const same = (x, y) => [x, y];
  const geo = { evenodd: false, subpaths: parsePath([box(0, 0, 9, 9), box(2, 2, 3, 3), box(8, 0, 5, 9), box(30, 0, 5, 9)].join(' '), same) };
  assert.deepEqual(splitGlyphs(geo).map((g) => g.subpaths.length), [3, 1]);
  const arch = inkBox([{ evenodd: false, subpaths: parsePath('M 0 0 C 0 -10 10 -10 10 0', same) }]);
  assert.deepEqual([arch.x, arch.y, arch.w, arch.h], [0, -7.5, 10, 7.5]);
});
const colorsBundle=await build({entryPoints:['packages/figma-plugin/src/ui/colors.ts'],bundle:true,write:false,platform:'node',format:'esm'});
const {applyColors}=await import('data:text/javascript;base64,'+Buffer.from(colorsBundle.outputFiles[0].text).toString('base64'));
test('offline CMYK export retains RGB and named spot intent',()=>{
 const paint={type:'solid',color:{r:1,g:0,b:0},opacity:1,spot:true,swatch:'Spot/Red'};
 const doc={artboards:[{fills:[paint],children:[]}]};
 const out=applyColors(doc,()=>({}));assert.equal(out.artboards[0].fills[0].cmyk,undefined);assert.equal(out.artboards[0].fills[0].spot,true);assert.deepEqual(out.artboards[0].fills[0].color,paint.color);assert.equal(doc.artboards[0].fills[0],paint);
});
let builder=await readFile('packages/ai-panel/jsx/builder.jsx','utf8');
builder=builder.replace(/  return \{\r?\n    build: function\s*\(/, '  globalThis.testBuilder = {makeClipping: makeClipping, prepareTextRuns: prepareTextRuns, unavailableFont: unavailableFont, resetFonts: function() { fontIndex = null; }, layout: function(boards, rect) { opts = {}; return layout(boards, rect); }};\n$&');
const sandbox={$:{evalFile(){},fileName:'builder.jsx'},File:function(){this.parent={fsName:'.'}},ZOrderMethod:{BRINGTOFRONT:1}};
vm.createContext(sandbox);vm.runInContext(builder,sandbox);
test('72 landscape pages with bleed fit around the original canvas center', () => {
  const boards = Array.from({length: 72}, (_, i) => ({
    rect: {x: 2000 * i, y: 0, w: 1457, h: 827},
    trim: {x: 2000 * i + 8.5, y: 8.5, w: 1440, h: 810}
  }));
  const positions = sandbox.testBuilder.layout(boards, [0, 810, 1440, 0]);
  assert.equal(positions.length, 72);
  for (const [i, p] of positions.entries()) {
    assert.ok(Math.abs(p.x + 720 - 720) + 1457 / 2 < 8192);
    assert.ok(Math.abs(p.y + 405 + 405) + 827 / 2 < 8192);
    for (const other of positions.slice(0, i)) {
      assert.ok(Math.abs(p.x - other.x) >= 1457 || Math.abs(p.y - other.y) >= 827);
    }
  }
});
test('the standard build call honors a save request forwarded by an older panel', () => {
  function PayloadFile() {
    this.parent = { fsName: '.' };
    this.open = () => true;
    this.read = () => JSON.stringify({ output: 'save-ai' });
    this.close = () => {};
  }
  let dialogs = 0;
  PayloadFile.saveDialog = () => { dialogs++; return null; };
  const host = { $: sandbox.$, File: PayloadFile };
  vm.runInNewContext(builder, host);
  assert.deepEqual(JSON.parse(host.f2aBuild('payload.json')), { ok: true, cancelled: true });
  assert.equal(dialogs, 1);
});
test('clipping sets an explicit mask, empty clipping groups remain harmless',()=>{
 const path={typename:'PathItem',zOrder(){}}; const group={pageItems:[{},path]};
 sandbox.testBuilder.makeClipping(group,path);assert.equal(path.clipping,true);assert.equal(group.clipped,true);
 const empty={pageItems:[path]};sandbox.testBuilder.makeClipping(empty,path);assert.equal(path.clipping,false);assert.equal(empty.clipped,undefined);
 const open={typename:'PathItem',closed:false,zOrder(){}};
 const poisoned={pageItems:[{},open]};
 sandbox.testBuilder.makeClipping(poisoned,open);assert.equal(open.clipping,false);assert.equal(poisoned.clipped,undefined);
 const dotA={typename:'PathItem',closed:true}, dotB={typename:'PathItem',closed:true};
 const compound={typename:'CompoundPathItem',pathItems:[dotA,dotB],zOrder(){}};
 const dots={pageItems:[{},compound]};
 sandbox.testBuilder.makeClipping(dots,compound);assert.equal(dotA.clipping,true);assert.equal(dotB.clipping,true);
});

test('mixed font offsets follow Illustrator line endings, including a CRLF split across runs', () => {
  const parts = ['Loos\r', '\nUrbalis CBTC', '\r\nLoos'];
  let end = 0;
  const runs = parts.map(part => {
    const start = end;
    end += part.length;
    return { start, end, textCase: 'ORIGINAL' };
  });
  const result = sandbox.testBuilder.prepareTextRuns(parts.join(''), runs);
  assert.equal(result.contents, 'Loos\rUrbalis CBTC\rLoos');
  assert.deepEqual(Array.from(result.offsets), [0, 5, 17, 22]);
});
test('a font is found when Illustrator splits family and style differently, and reported when absent', () => {
  sandbox.app = { textFonts: [{ family: 'Loos', style: 'ExtraWide Black', name: 'Loos-XWBlack' }, { family: 'DM Sans', style: 'Regular', name: 'DMSans' }] };
  sandbox.testBuilder.resetFonts();
  const text = (fontFamily, fontStyle, characters = 'Abc') => ({ characters, runs: [{ start: 0, end: characters.length, fontFamily, fontStyle }] });
  const { unavailableFont } = sandbox.testBuilder;
  assert.equal(unavailableFont(text('Loos ExtraWide', 'Black')), null);
  assert.equal(unavailableFont(text('DM Sans', 'Bold')), 'DM Sans Bold');
  assert.equal(unavailableFont(text('DM Sans', 'Bold', ' \n')), null);
});
