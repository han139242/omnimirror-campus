import {sensors, mechanisms, localSourceDirectory, vscodeSourceUrl} from './source-guide.js';
/* 源码与系统机制页。展示每种传感器的讲解、源码定位和托盘算法观察。 */
const $=id=>document.getElementById(id);
const num=n=>Number.isFinite(n)?n.toLocaleString('zh-CN'):'—';
const pct=(a,b)=>b?`${(a/b*100).toFixed(1)}%`:'—';
const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;};

const pythonTokens = /(?<comment>#.*)|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?<keyword>\b(?:def|for|in|while|if|elif|else|not|and|or|is|return|continue|break|raise|True|False|None)\b)|(?<number>\b(?:0x[\da-f]+|\d[\d_]*(?:\.\d+)?)\b)/gi;
const javascriptTokens = /(?<comment>\/\/.*)|(?<string>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(?<keyword>\b(?:function|const|let|if|else|return|for|of|typeof|true|false|null|undefined)\b)|(?<number>\b(?:0x[\da-f]+|\d[\d_]*(?:\.\d+)?)\b)/g;

function highlightedLine(text, pattern) {
  const row = node('span', undefined, 'editor-line-text');
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    row.append(text.slice(offset, match.index));
    const kind = Object.keys(match.groups).find(key => match.groups[key] !== undefined);
    row.append(node('span', match[0], `editor-${kind}`));
    offset = match.index + match[0].length;
  }
  row.append(text.slice(offset));
  return row;
}
/* 把教学摘录分成带行号的行，并对注释、关键语句逐项说明。 */
function sourceEditor({file, symbol, line, code, notes}) {
  const python = file.endsWith('.py');
  const language = python ? 'Python' : 'JavaScript';
  const runtime = python ? '树莓派' : file.startsWith('public/') ? '浏览器' : 'Node.js';
  const lines = code.split('\n');
  const range = lines.length === 1 ? `第 ${line} 行` : `第 ${line}–${line + lines.length - 1} 行`;
  const example = node('figure', undefined, 'source-excerpt');
  const caption = node('figcaption', undefined, 'editor-toolbar');
  const fileLabel = node('code', file, 'editor-file');
  caption.append(fileLabel, node('span', `${language} · ${runtime}`, 'editor-language'));

  const breadcrumb = node('div', undefined, 'editor-location');
  breadcrumb.append(node('code', symbol), node('span', range));
  const pre = node('pre', undefined, 'editor-scroll');
  pre.tabIndex = 0;
  pre.setAttribute('aria-label', `${file} 的 ${symbol}，${range}，只读源码摘录`);
  const content = node('code');
  let hasComments = false;
  for (const [index, text] of lines.entries()) {
    const row = node('span', undefined, 'editor-line');
    if (/^\s*(?:#|\/\/)/.test(text)) {
      row.classList.add('editor-comment-line');
      hasComments = true;
    }
    const number = node('span', String(line + index), 'editor-line-number');
    number.setAttribute('aria-hidden', 'true');
    row.append(number, highlightedLine(text, python ? pythonTokens : javascriptTokens));
    content.append(row, '\n');
  }
  pre.append(content);
  const footer = node('div', undefined, 'editor-footer');
  footer.append(node('span', '只读源码摘录'));
  if (hasComments) footer.append(node('span', `${python ? '#' : '//'} 绿色文字为源码注释`, 'editor-comment'));
  example.append(caption, breadcrumb, pre, footer);
  if (notes?.length) {
    const readingGuide = node('div', undefined, 'editor-notes');
    const items = node('dl');
    for (const [term, meaning] of notes) {
      const label = node('dt');
      label.append(node('code', term));
      items.append(label, node('dd', meaning));
    }
    readingGuide.append(node('h4', '代码说明'), items);
    example.append(readingGuide);
  }
  return example;
}
/* 为感知模块生成切换入口，并将已配置的本地目录和精确行号交给 VS Code。 */
function sensorWorkbench() {
  const files = $('sensor-files'), panel = $('sensor-file');
  const settings = $('local-source-settings'), input = $('local-source-directory');
  const openSource = node('a', '在 VS Code 打开源码', 'source-vscode-link');
  const directoryKey = 'campus.vscodeSourceDirectory';
  let directory = '', excerpt = sensors[0].sources[0];
  try {
    directory = localSourceDirectory(localStorage.getItem(directoryKey) ?? '');
  } catch {
    // The directory can still be set for this page when browser storage is unavailable.
  }
  input.value = directory;
  settings.hidden = false;

  function updateSourceLink() {
    openSource.href = vscodeSourceUrl(directory, excerpt) ?? '#local-source-settings';
    openSource.title = `${excerpt.file}:${excerpt.line}`;
  }

  openSource.addEventListener('click', event => {
    if (directory) return;
    event.preventDefault();
    settings.open = true;
    input.focus();
  });
  input.addEventListener('input', () => input.setCustomValidity(''));
  $('local-source-form').addEventListener('submit', event => {
    event.preventDefault();
    const path = localSourceDirectory(input.value);
    if (!path) {
      input.setCustomValidity('请输入小镜Campus 项目文件夹的完整路径，例如 D:\\小镜Campus');
      input.reportValidity();
      return;
    }
    directory = path;
    input.value = directory;
    updateSourceLink();
    try {
      localStorage.setItem(directoryKey, directory);
      settings.open = false;
    } catch {
      $('local-source-note').textContent = '目录已在本页生效，刷新后需要重新设置。';
    }
    openSource.focus();
  });

  function select(lesson) {
    for (const button of files.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.sensor === lesson.id));
    }
    const title = node('h3', lesson.title);
    title.id = 'sensor-file-title';
    const head = node('div', undefined, 'source-card-head');
    const heading = node('div', undefined, 'source-sensor-heading');
    heading.append(title, node('span', lesson.model, 'source-model'));
    excerpt = lesson.sources[0];
    updateSourceLink();
    head.append(heading, openSource);
    const purpose = node('section', undefined, 'sensor-purpose');
    purpose.append(node('h4', '这段代码做什么'), node('p', lesson.result));
    if (lesson.related) {
      const link = node('a', lesson.related.label + ' →', 'sensor-related');
      link.href = '#' + lesson.related.id;
      purpose.append(link);
    }
    const explanation = node('div', undefined, 'source-explanation');
    const reason = node('section');
    reason.append(node('h4', '为什么这么写'), node('p', lesson.reason));
    const use = node('section');
    use.append(node('h4', '在小镜里有什么用'), node('p', lesson.use));
    explanation.append(reason, use);
    panel.replaceChildren(head, purpose, ...lesson.sources.map(sourceEditor), explanation);
    if (lesson.applicationSource) {
      const details = node('details', undefined, 'source-application');
      details.append(node('summary', '查看镜面唤醒和待机的代码'), sourceEditor(lesson.applicationSource));
      panel.append(details);
    }
  }

  for (const sensor of sensors) {
    const button = node('button');
    button.type = 'button';
    button.dataset.sensor = sensor.id;
    button.setAttribute('aria-controls', panel.id);
    button.append(node('strong', sensor.title), node('span', sensor.model));
    button.addEventListener('click', () => select(sensor));
    files.append(button);
  }
  select(sensors[0]);
}

function lessonCard(lesson) {
  const {id, title, result, reason, sources, steps, parameters} = lesson;
  const card = node('article', undefined, 'source-card');
  card.id = id;
  card.tabIndex = -1;
  if (steps) card.classList.add('source-algorithm');
  const head = node('div', undefined, 'source-card-head');
  head.append(node('h3', title));

  const entry = sources[0];
  const location = node('p', undefined, 'source-location');
  location.append(node('code', entry.file), ' · ', node('code', entry.symbol));

  const details = node('details');
  const label = steps ? '查看 5 步判定源码' : '查看源码和原因';
  const summary = node('summary', label);
  summary.setAttribute('aria-label', `${label} · ${title}`);
  details.append(summary, node('p', reason), ...sources.map(sourceEditor));
  if (steps) {
    const list = node('ol', undefined, 'source-step-list');
    for (const {title, body, source} of steps) {
      const item = node('li');
      item.append(node('h4', title), node('p', body), sourceEditor(source));
      list.append(item);
    }
    details.append(list);
  }
  if (parameters) {
    const defaults = node('details', undefined, 'algorithm-parameters');
    defaults.append(node('summary', '查看默认算法参数'), sourceEditor(parameters));
    details.append(defaults);
  }
  card.append(head, node('p', result), location, details);
  return card;
}

function head(table,cols){
  const tr=document.createElement('tr');
  for(const c of cols){tr.append(node('th',c));}
  table.tHead.replaceChildren(tr);
}
function rows(table,list,build){
  table.tBodies[0].replaceChildren(...list.map(build));
}
function metaAdd(box,label,value,cls){
  const s=node('span');s.append(label+' ');
  const b=node('b',String(value));if(cls)b.className=cls;s.append(b);box.append(s);
}
/* 单独展示带人工标签的评估状态和可证指标，历史探索留在其它区域。 */
function renderLabelled(data){
  const report=data?.status==='available'?data:null;
  $('labelled-result').hidden=!report;
  if(!report){
    $('labelled-status').textContent=data?.status==='incomplete'
      ?'人工标注报告未通过完整性检查。'
      :'待实机采集。可以先做 7 轮预实验，记录实际取放与轻碰后再比较。';
    return;
  }
  const table=$('labelled-compare');
  const {A,B}=report.metrics;
  $('labelled-status').textContent=report.phase==='pilot'
    ?`7 轮实机预实验 · 5 轮取放、2 轮轻碰 · 每版 ${num(A.samples)} 个标注样本 · 默认参数`
    :`55 轮实机验收对照 · 每版 ${num(A.samples)} 个标注样本 · 冻结参数`;
  $('labelled-sha').textContent=report.inputSha256;
  head(table,['指标','A 固定阈值','B 滤波迟滞']);
  rows(table,[
    ['逐点正确率',pct(A.correct,A.samples),pct(B.correct,B.samples)],
    ['误报样本',num(A.falsePositive),num(B.falsePositive)],
    ['漏报样本',num(A.falseNegative),num(B.falseNegative)],
    ['未判定样本',num(A.unknown),num(B.unknown)],
    ['整次放卡未检测到',num(A.missedPut),num(B.missedPut)],
    ['整次取卡未检测到',num(A.missedTake),num(B.missedTake)],
    ['动作响应中位数（ms）',num(A.medianMs),num(B.medianMs)],
    ['动作响应 P90（ms）',num(A.p90Ms),num(B.p90Ms)]
  ],values=>{
    const tr=document.createElement('tr');
    tr.append(...values.map(value=>node('td',value)));
    return tr;
  });
}

async function load(){
  try{
    const r=await fetch('/api/ab-replay',{cache:'no-store'});
    const data=await r.json();
    if(r.status===401)throw new Error('请先返回计划页，使用配对码登录。');
    if(!r.ok)throw new Error(data.error||'A/B 回放结果读取失败。');
    renderLabelled(data.labelled);
    $('state').textContent='已读取回放结果';
    const src=$('source');src.replaceChildren();
    metaAdd(src,'有效读数',num(data.points)+' 点');
    metaAdd(src,'连续段',data.segments+' 段');
    metaAdd(src,'历史帧距中位',data.cadenceMs+' ms');
    metaAdd(src,'时间跨度',`${data.spanLocal[0]} → ${data.spanLocal[1]}`);
    metaAdd(src,'空盘中位数',data.calibration.empty);
    metaAdd(src,'校园卡中位数',data.calibration.card);
    metaAdd(src,'噪声(MAD)',data.calibration.noise);
    metaAdd(src,'证据文件',data.evidencePath);
    $('disclosure').textContent=data.gradedReason||'';

    const tuned=data.runWithCadenceTuned, frozen=data.runWithDefaults||data.runWithFrozenDefaults;
    head($('compare'),['指标','A 固定阈值','B 滤波迟滞','差']);
    const list=[
      ['总样本（同一批数据）',num(data.points),num(data.points),'—'],
      ['判定为“有卡”的样本',num(tuned.a.present),num(tuned.b.present),`B 少 ${num(tuned.a.present-tuned.b.present)} 点`],
      ['状态切换次数（非误判数）',num(tuned.a.flips)+' 次',num(tuned.b.flips)+' 次','不据此认定性能提升'],
      ['无法判定的样本',num(tuned.a.unknown),num(tuned.b.unknown),'未知不计作正确'],
      ['判定覆盖率',pct(data.points-tuned.a.unknown,data.points),pct(data.points-tuned.b.unknown,data.points),'与正确率分开'],
      ['两版都给出结论且一致的样本','—','—',`${num(tuned.agreement.same)} / ${num(tuned.agreement.comparable)}（${pct(tuned.agreement.same,tuned.agreement.comparable)}）`]
    ];
    rows($('compare'),list,r=>{
      const tr=document.createElement('tr');
      tr.append(node('td',r[0]));
      tr.append(node('td',r[1]));
      tr.append(node('td',r[2]));
      tr.append(node('td',r[3],'muted'));
      return tr;
    });
    $('compare-note').textContent=`回放参数 gap_ms=${tuned.parameters.gap_ms}，历史帧距 ${data.cadenceMs} ms。没有人工真值标签，不能计算准确率；较少切换可能源于更多未判定。${data.methodologyVersion===2?'校准来自原始实测点，输入数据和算法源码有哈希可追溯。':'旧回放未使用新证据口径，请重新生成。'}`;

    const fz=$('frozen');fz.replaceChildren();
    metaAdd(fz,'默认参数 gap_ms（未冻结）',frozen.parameters.gap_ms);
    metaAdd(fz,'B 判定为有卡',num(frozen.bPresent)+' / '+num(frozen.n),'warn');
    $('frozen-note').textContent=frozen.disclosure;

    head($('segments'),['时间段','样本','A 翻转','B 翻转','B 未就绪','原始读数范围']);
    rows($('segments'),data.segmentsDetail,r=>{
      const tr=document.createElement('tr');
      tr.append(node('td',`${r.from} → ${r.to}`));
      tr.append(node('td',num(r.samples)));
      tr.append(node('td',num(r.aFlips)));
      tr.append(node('td',num(r.bFlips),r.bFlips<r.aFlips?'good':''));
      tr.append(node('td',num(r.bWarming),'muted'));
      tr.append(node('td',`${r.rawRange[0]} – ${r.rawRange[1]}`));
      return tr;
    });
    return true;
  }catch(e){$('error').textContent=e.message;$('state').textContent='读取失败';$('labelled-status').textContent='实验报告暂时无法读取';return false;}
}

sensorWorkbench();
$('mechanism-lessons').replaceChildren(...mechanisms.map(lessonCard));
const replay=$('replay');
let loading=false, loaded=false;
replay.addEventListener('toggle', async () => {
  if (!replay.open || loading || loaded) return;
  loading = true;
  $('error').textContent = '';
  $('state').textContent = '正在读取回放';
  try {
    loaded = await load();
  } finally {
    loading = false;
  }
});
function openLinkedSection() {
  const section = $(location.hash.slice(1));
  if (section === replay) replay.open = true;
  if (section?.classList.contains('source-card')) {
    section.querySelector(':scope > details').open = true;
    section.scrollIntoView({block: 'start'});
  }
}
window.addEventListener('hashchange', openLinkedSection);
document.querySelector('.source-guide').addEventListener('click', event => {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const link = event.target.closest('a[href^="#"]');
  if (link?.hash === location.hash) openLinkedSection();
});
openLinkedSection();
