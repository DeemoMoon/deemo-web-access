/**
 * 引擎层共用的日历日期校验（年/月/日是否真实存在），防 `2025-02-31` 被 `Date` 静默滚到 3 月。
 *
 * 与 `contract/timeWindow.ts::calendarDate` 的判定一致；但引擎层**不 import contract**
 * （分层边界），故这里单列一份"纯范围判定"给 exa/tavily 的 `isValidCalendarDate` 复用。
 * 各家仍保留自己的输入切片与错误类型（exa 截前 10 位、tavily 全串 split），只共用这段逻辑。
 */
export function isValidCalendarParts(year: number, month: number, day: number): boolean {
	if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day) || year < 1000) {
		return false;
	}
	const date = new Date(Date.UTC(year, month - 1, day));
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
