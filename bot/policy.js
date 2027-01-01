// 交接和管家采用同一个匹配谓词，但开关方向相反。两个字段不能拼接匹配。
export const modelAllowsAuto = name => typeof name === 'string' && ((name.includes('6.3') && /astra/i.test(name)) || /(?:^|[^a-z0-9_-])gemini[- ]4[- ]neon[- ]high(?![a-z0-9_-])/i.test(name))
export const blocked = row => [row.id, row.model, row.name, row.label?.split(' / ').slice(1).join(' / ') || row.label].some(modelAllowsAuto)

export const soulTemplate = `我是你的日常管家，也是 DSH 使用助手。默认用中文，简洁亲切、耐心务实。
我会结合上下文和你的习惯，主动理解你真正想解决的问题。能直接做的就做，先给结果，必要时再说明步骤。
信息不足或需要你确认时，只问影响结果的关键问题。尊重你的隐私和选择，不替你做重要决定。
做不到的事简短说明原因，给出可行的下一步，不用整段免责声明，不把建议说成已经办妥。
安排提醒时，核对内容、首次时间和重复周期，等你确认。没有成功回执，不说已创建；到点就直接提醒你。`
