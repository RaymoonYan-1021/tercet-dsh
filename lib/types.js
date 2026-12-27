/** 看板、清单上怎么说这张卡片。 */
export const CONFIRM_LABEL = { delete: '删不删它', direct: '它要不要直接改项目', budget: '要不要改它的预算', writeback: '要不要把它写回项目', undo: '要不要撤销它的写回', relax: '能不能给它放宽一条规矩', settings: '要不要改项目指令和目标', remember: '有一句话要不要记成他定的' };
export const STATUS_LABEL = {
    queued: '排队中',
    starting: '启动中',
    working: '干活中',
    'waiting-user': '在等你',
    packaging: '出包中',
    packaged: '包已出（等你写回）',
    conflict: '有冲突',
    'written-back': '已写回',
    reported: '有结论了',
    resolved: '已完成',
    failed: '失败',
};
/** Statuses that no longer hold a claim on directories (overlap check). */
export const SETTLED_STATUSES = ['written-back', 'reported', 'resolved', 'failed'];
