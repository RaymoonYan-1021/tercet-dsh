/** Small helper for raw ToolDefinitions (no @deepseek-ai runtime imports) returning text. */
import { log } from './log.js';
import { whole } from './util.js';
/** 装一个工具：DSH 不收这一个，就只少这一个，其余照装。 */
export function mountTool(ctx, definition) {
    log.mount('工具·' + definition.name, '登记', () => ctx.tools.register(definition));
}
/** 模型自己填错了（名字、参数），不是插件坏了：记警告，不算故障。 */
export class ToolInputError extends Error {
    constructor(message) { super(message); this.name = 'UserFacingError'; }
}
/** 写了什么不进日志，只记各多少个字。open：这几样写法对得上的照记（编号、哪一种）。不是字的（数、开关）照记。 */
export const sizesOnly = (input, open) => Object.fromEntries(Object.entries(input).map(([key, value]) => [key, typeof value === 'number' || typeof value === 'boolean' || value === null || value === undefined || (typeof value === 'string' && (!value || open[key]?.test(value))) ? value : `（${(typeof value === 'string' ? value : JSON.stringify(value) ?? '').length} 个字）`]));
/** 写了 open 的工具：别处（守门拦下它时）也要记它的参数的，照同一份规矩。 */
const quiet = new Map();
export const argsForLog = (name, args) => { const open = quiet.get(name); return open ? sizesOnly((args ?? {}), open) : args; };
export function textTool(spec) {
    if (spec.open)
        quiet.set(spec.name, spec.open);
    return {
        name: spec.name,
        description: spec.description,
        parameters: { type: 'object', additionalProperties: false, properties: spec.properties, required: spec.required },
        output: spec.output ?? { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        ...spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {},
        async execute(args, exec) {
            const input = (args ?? {}), shown = spec.logged?.(input) ?? argsForLog(spec.name, input);
            const started = Date.now(), who = exec?.agent?.id;
            try {
                for (const key of spec.required) {
                    const v = input[key];
                    if (v === undefined || v === null || (typeof v === 'string' && !v.trim()))
                        throw new ToolInputError(`缺少参数 ${key}`);
                }
                // 给模型看的都从这里出去：哪一处截短时切开了一个表情，剩下的半个在这里去掉
                const out = await spec.execute(input, exec), answer = whole(typeof out === 'string' ? out : out.text);
                log.info('工具', `${spec.name}（${Date.now() - started} 毫秒）`, { 会话: who, 参数: shown, 返回: typeof out !== 'string' ? out.log : spec.open ? /^[^：:「。\n]*/.exec(answer)[0].slice(0, 60) : answer.slice(0, 600) });
                return typeof out === 'string' ? answer : out.value ?? answer;
            }
            catch (error) {
                if (error?.name === 'UserFacingError')
                    log.warn('工具', `${spec.name} 没做成`, error.message, { 会话: who, 参数: shown });
                else
                    log.error('工具', `${spec.name} 出错`, error, { 会话: who, 参数: shown, 毫秒: Date.now() - started });
                throw error;
            }
        },
    };
}
export function str(v) {
    return typeof v === 'string' ? v.trim() : '';
}
export function strList(v) {
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim() !== '').map(x => x.trim()) : [];
}
