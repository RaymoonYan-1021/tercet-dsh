import { AT_END } from './docs.js';
import { SHOWN_TEXT_MAX } from './shown.js';
import { mountTool, str, textTool } from './tooling.js';
import { ADD_CHART, FINISH_DOC, IMAGE_DOC, INSERT_DOC, NEW_DOC, OUTLINE_DOC, READ_DOC, REPLACE_DOC, SECTION_DOC, SET_CHART } from './util.js';
/** 原文要一字不差：头尾的空格、换行也算（str 会去掉）。 */
const whole = (v) => typeof v === 'string' ? v : '';
const size = (v) => `${whole(v).length} 个字`;
/** 正文怎么写：直接交全文的、写一节的是同一段话。 */
const HOW = `列表、表格、**加粗**、链接都行。只写正文，不写“好的，这是……”；不要指定颜色、字体、字号、页眉页脚，不要加装饰方框或英文小标题。要画图，就在正文里顶格写一块围栏代码，程序照着画。流程图：\`\`\`mermaid 下面写 flowchart TD，再一行一条：A[下单] --> B{有货吗}、B -->|有| C[发货]（不要用 subgraph）；数据图：\`\`\`chart 下面写一段 JSON：{"type":"bar","title":"二月卖得更多，18 箱","unit":"箱","source":"示例数据","labels":["一月","二月"],"series":[{"name":"销量","values":[12,18]}]}：type 是 bar（比较多少）、line（看变化）、pie（看占比）；title 直接写结论；labels 和每组 values 个数要一样，没有的数写 null；source 写数据从哪来的，自己编的一定写“示例数据”。不要自己生成图片文件，不要用脚本画图`;
const PLAN = { title: { type: 'string', description: '这一节的小标题，几个字' }, plan: { type: 'string', description: '一句话写清这一节准备讲什么，他在文档里看得到；不写“待补充”' } };
/** 正写着的那一份。 */
const DRAFT = { type: 'string', description: '哪一份：填文档编号或标题；不填，就是你正写着、还没写完的那一份' };
/** 一节的编号，或者小标题。 */
const SECTION = { type: 'string', description: '哪一节：填编号（例如 s3），建大纲时告诉过你；填小标题也行，一字不差' };
/** 结果里有小标题、计划、他改了什么：日志里只记做成了没有，没做成的记原因，方引号里的字去掉。 */
const quiet = async (work) => { const text = await work; return { text, log: /^(?:文档|这一节|大纲)?没/.test(text) ? text.slice(0, 200).replace(/「[^」]*」?/g, '「…」') : text.split(/[：:，。\n]/)[0] }; };
const DOC = { type: 'string', description: '哪一份：填文档编号（写成时告诉过你）；填标题也行，一字不差。不填，就是用户正开着的那一份；他没开着，就是最近写过、改过的一份' };
export function registerDocTools(ctx, threads) {
    mountTool(ctx, textTool({
        name: NEW_DOC,
        description: `新写一份文档：用户要文章、方案、报告、计划、总结，或者说“整理成文档”时用它。先只交标题和每一节的计划（sections），不写正文：对话里马上出现一张卡片，他点开就看得到大纲，方向不对能当场说。然后用 ${SECTION_DOC} 一节一节写，都写好了用 ${FINISH_DOC}。这一步要快：在它之前不查资料、不长时间想，也不用另外列清单。大约三段以内、不分节的，才直接把正文填进 markdown，一次写完。存、排版、显示都由程序做：不用建文件，不要启动 Word、WPS、记事本，不要开浏览器，不要写脚本。写过的那一份要改、要加内容，用 ${READ_DOC} 读了再用 ${REPLACE_DOC}、${INSERT_DOC}，不要再新建。几句话说得清的直接说，不用它；他要拿去发给别人的稿子用 thread_draft。写文档不算交付，也不算交结论。`,
        properties: {
            title: { type: 'string', description: '文档的标题，显示在最上面和卡片上' },
            sections: { type: 'array', description: '大纲：每一节一条，按先后。只有计划，不写正文', items: { type: 'object', additionalProperties: false, properties: PLAN, required: ['title', 'plan'] } },
            markdown: { type: 'string', description: `只给很短、不分节的用：全文（最多 ${SHOWN_TEXT_MAX} 个字），标题不用再写一遍。填了它就不要填 sections。${HOW}` },
        },
        required: ['title'],
        logged: args => ({ 标题: str(args.title), 几节: Array.isArray(args.sections) ? args.sections.length : 0, 正文: size(args.markdown) }),
        execute: (args, exec) => quiet(threads.docs.create(exec.agent, String(exec.callId ?? ''), { title: str(args.title), markdown: whole(args.markdown), sections: args.sections })),
    }));
    mountTool(ctx, textTool({
        name: SECTION_DOC,
        description: '写文档的一节：用正文换掉这一节的灰色占位，他打开着的页面马上看得到。一节一次，按顺序写，写完一节就交一节，不要攒在一起。要查资料、要画图的，写到那一节再去查、去画。返回里会告诉你用户刚改了哪里、不要哪一节、自己写了哪一节：都照他的，不要改回去，也不要补回来。他自己写的、删掉的，这里会退回，跳过就好。',
        properties: { doc: DRAFT, section: SECTION, markdown: { type: 'string', description: `这一节的正文：小标题不用写（程序会加），里面再分小节用 ###。${HOW}` } },
        required: ['section', 'markdown'],
        logged: args => ({ 文档: str(args.doc), 哪一节: str(args.section), 正文: size(args.markdown) }),
        execute: (args, exec) => quiet(threads.docs.section(exec.agent, String(exec.callId ?? ''), { doc: str(args.doc), section: args.section, markdown: whole(args.markdown) })),
    }));
    mountTool(ctx, textTool({
        name: OUTLINE_DOC,
        description: '改文档的大纲：增加、删除、改名，只能动还没写的章节，文档里的占位当场跟着变。写着写着发现结构不合适，或者用户说“第三节不要了”“换成给新手看的”时用它；要合并两节，就去掉一节、改另一节的计划。写好了的不用它。',
        properties: {
            doc: DRAFT,
            add: { type: 'array', description: '要增加的章节', items: { type: 'object', additionalProperties: false, properties: { ...PLAN, after: { type: 'string', description: '加在哪一节后面：填编号或小标题；不填就加在最后' } }, required: ['title', 'plan'] } },
            remove: { type: 'array', items: { type: 'string' }, description: '要去掉的章节：编号或小标题' },
            rename: { type: 'array', description: '要改小标题或计划的章节，不改的那一样不用填', items: { type: 'object', additionalProperties: false, properties: { section: SECTION, ...PLAN }, required: ['section'] } },
        },
        required: [],
        logged: args => ({ 文档: str(args.doc), ...Object.fromEntries([['增加', args.add], ['去掉', args.remove], ['改', args.rename]].map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])) }),
        execute: (args, exec) => quiet(threads.docs.amend(exec.agent, { doc: str(args.doc), add: args.add, remove: args.remove, rename: args.rename })),
    }));
    mountTool(ctx, textTool({
        name: FINISH_DOC,
        description: '文档写完了：各节都写好、通读过一遍、前后对不上的改过以后用它。还有没写的章节会退回，告诉你是哪几节。',
        properties: { doc: DRAFT },
        required: [],
        logged: args => ({ 文档: str(args.doc) }),
        execute: (args, exec) => quiet(threads.docs.finish(exec.agent, str(args.doc))),
    }));
    mountTool(ctx, textTool({
        name: READ_DOC,
        description: '读一份文档现在的全文，包括用户自己改过的地方。改之前先用它：他随时会在页面上直接改，照旧的样子改会被退回。',
        properties: { doc: DOC },
        required: [],
        logged: args => ({ 文档: str(args.doc) }),
        execute: (args, exec) => threads.docs.read(exec.agent, str(args.doc)),
    }));
    mountTool(ctx, textTool({
        name: REPLACE_DOC,
        description: '改文档里的一段：只换 find 那一段，别处一个字都不动，用户打开着的页面马上跟着变。一次一处，几处就调用几次。find 在全文里没有、或者不止一处，会退回来说明原因，重新读一遍再试。',
        properties: {
            doc: DOC,
            find: { type: 'string', description: '原文里要换掉的那一段，一字不差地抄（连 Markdown 的记号），在全文里只能有一处' },
            replace: { type: 'string', description: '换成什么；要删掉这一段，就填一个空的' },
        },
        required: ['find'], // 必填的不收空的，而 replace 可以是空的（删掉那一段），漏填由 docs.ts 退回
        logged: args => ({ 文档: str(args.doc), 原文: size(args.find), 换成: size(args.replace) }),
        execute: (args, exec) => threads.docs.replace(exec.agent, { doc: str(args.doc), find: whole(args.find), replace: args.replace }),
    }));
    mountTool(ctx, textTool({
        name: INSERT_DOC,
        description: '在文档的某个标题或段落后面加内容，原来的字一个都不动，用户打开着的页面马上跟着变。位置对不上会退回来说明原因，重新读一遍再试。',
        properties: {
            doc: DOC,
            after: { type: 'string', description: `加在哪后面：标题就写那一整行（例如“## 结论”），段落就一字不差地抄其中一段，在全文里只能有一处；加在全文最后面写“${AT_END}”` },
            markdown: { type: 'string', description: `要加的内容，写成 Markdown；要表格就写 Markdown 表格。图表用 ${ADD_CHART}` },
        },
        required: ['after', 'markdown'],
        logged: args => ({ 文档: str(args.doc), 位置: size(args.after), 加上: size(args.markdown) }),
        execute: (args, exec) => threads.docs.insert(exec.agent, { doc: str(args.doc), after: str(args.after), markdown: whole(args.markdown) }),
    }));
    const LABELS = { type: 'array', items: { type: 'string' }, description: '每一项叫什么，例如 ["苹果","香蕉","橙子"]' };
    const SERIES = { type: 'array', description: '1–4 组数据；饼图只能一组、不能有负数', items: { type: 'object', additionalProperties: false, required: ['name', 'values'], properties: { name: { type: 'string', description: '这一组叫什么，例如“销量”' }, values: { type: 'array', items: { type: ['number', 'null'] }, description: '和 labels 一一对应，个数要一样；没有的写 null' } } } };
    const TYPE = { type: 'string', enum: ['bar', 'line', 'pie'], description: 'bar 柱状图：比较多少；line 折线图：看变化；pie 饼图：看占比，超过 6 项的把小的合并成“其他”' };
    const TITLE = { type: 'string', description: '图的标题，直接写结论，例如“苹果卖得最多，一周 120 斤”' }, UNIT = { type: 'string', description: '单位，例如“斤”；没有就不填' };
    const SOURCE = { type: 'string', description: '数据从哪来的：原文、用户给的、查到的哪份资料。没有真实数据、自己编的，一定写“示例数据”，并在回复里说明' };
    const given = (args) => Object.fromEntries(['type', 'title', 'unit', 'source', 'labels', 'series'].filter(k => args[k] !== undefined && args[k] !== null).map(k => [k, args[k]]));
    mountTool(ctx, textTool({
        name: ADD_CHART,
        description: '往文档里插一张图表（柱状图、折线图、饼图），插在讲到这些数的那一段后面，别的字一个都不动。你只给数据，怎么画、什么颜色由程序定；用户自己能直接改里面的数。不要为了图表去做网页、图片，也不要写脚本。几张图就调用几次，各放在各自的段落后面，不要堆在文末。',
        properties: { doc: DOC, after: { type: 'string', description: `插在哪后面：和 ${INSERT_DOC} 的 after 一样写` }, type: TYPE, title: TITLE, unit: UNIT, source: SOURCE, labels: LABELS, series: SERIES },
        required: ['after', 'type', 'title', 'source', 'labels', 'series'],
        logged: args => ({ 文档: str(args.doc), 位置: size(args.after), 哪种: str(args.type), 几项: Array.isArray(args.labels) ? args.labels.length : 0 }),
        execute: (args, exec) => threads.docs.addChart(exec.agent, { doc: str(args.doc), after: str(args.after), chart: given(args) }),
    }));
    mountTool(ctx, textTool({
        name: SET_CHART,
        description: '改文档里的一张图表：改几个数、换一种图、改标题……只填要改的，没填的照旧，别的图和字都不动。',
        properties: {
            doc: DOC, chart: { type: 'string', description: '哪一张：插的时候告诉你的编号，例如 c1（正文里那一块的 id）。不填，就是用户现在选中的那一张' },
            set: { type: 'array', description: '只改几个数时用它，例如 [{"label":"苹果","value":150}]', items: { type: 'object', additionalProperties: false, required: ['label', 'value'], properties: { label: { type: 'string' }, value: { type: ['number', 'null'] }, series: { type: 'string', description: '有几组数据时写明是哪一组' } } } },
            type: TYPE, title: TITLE, unit: UNIT, source: SOURCE, labels: LABELS, series: SERIES,
        },
        required: [],
        logged: args => ({ 文档: str(args.doc), 图表: str(args.chart), 改了: Object.keys(args).filter(k => k !== 'doc' && k !== 'chart') }),
        execute: (args, exec) => threads.docs.setChart(exec.agent, { doc: str(args.doc), chart: str(args.chart), change: given(args), set: args.set }),
    }));
    mountTool(ctx, textTool({
        name: IMAGE_DOC,
        description: '往文档里放一张图片：要在文档里放图就用它，不要自己在正文里写图片路径，也不要用脚本。图片会复制进这份文档，单独占一行，说明显示在图的下面，大小由用户自己拖。',
        properties: {
            doc: DOC,
            after: { type: 'string', description: `放在哪后面：和 ${INSERT_DOC} 的 after 一样写；放在全文最后面写“${AT_END}”` },
            image: { type: 'string', description: '哪一张：你副本里图片文件的路径，或者你交过的图片卡片的标题' },
            caption: { type: 'string', description: '图下面的一行说明，一句话；不用说明就不填' },
        },
        required: ['after', 'image'],
        logged: args => ({ 文档: str(args.doc), 位置: size(args.after), 图片: str(args.image), 说明: size(args.caption) }),
        execute: (args, exec) => threads.docs.image(exec.agent, { doc: str(args.doc), after: str(args.after), image: str(args.image), caption: str(args.caption) }),
    }));
}
