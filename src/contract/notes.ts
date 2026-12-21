/**
 * 降级信息的**类型化**与**单点渲染**。
 *
 * 为什么需要（借 free-search-mcp 的 `notes.rs`）：此前 `degraded` 由 compile、
 * runAll、toAnsweredOutcome、outcome 四处各自拼字符串，措辞不统一且容易漂移：
 *
 *   "include_domains has 2 sites; keenable accepts a single site, so results are filtered locally"
 *   "keenable: local domain filter 3 results -> 2"
 *   "limit clamped to 20 (tavily cap 20)"      ← 同一份输出里三种句式
 *
 * 现在生产者只产出**结构化事实**（哪个引擎、几个值、上限多少），文案只在
 * `renderNote()` 里生成一份。好处：
 *   1. 措辞无法在调用点各自演化；
 *   2. 断言可以断言事实（`code` + 数字），而不是匹配字符串；
 *   3. 文案渲染集中在 `renderNote()`，当前模型可见文案为英文。
 *
 * 语言边界：这里的文案是**模型可见**的，必须是英文（见 tools/web-search.ts [C6]）。
 */

export type DegradeNote =
	/** 条数被该引擎上限收敛 */
	| { code: "limit-clamped"; engine: string; value: number; cap: number }
	/** 域名数量超过该引擎可下推上限，被截断 */
	| { code: "include-truncated"; engine: string; kept: number; cap: number }
	/** 只支持单站，多站改为本地过滤 */
	| { code: "include-multi-site"; engine: string; sites: number; cap: number }
	/** 该引擎的域名排除不接受路径，路径被忽略 */
	| { code: "exclude-path-dropped"; engine: string; count: number }
	/** 该引擎的域名限定不接受路径，路径被忽略（限定会退化成整站） */
	| { code: "include-path-dropped"; engine: string; count: number }
	/** 日期无法解析，参数被忽略 */
	| { code: "date-unparsed"; engine: string; field: string }
	/** 该引擎不支持此字段，字段被丢弃 */
	| { code: "field-dropped"; engine: string; field: string }
	/** 上游给出的提示（自由文本，无法结构化） */
	| { code: "engine-warning"; engine: string; message: string }
	/** 本地站点过滤丢掉了若干条 */
	| { code: "domain-filtered"; engine: string; before: number; after: number }
	/** 时间兜底丢掉了若干条（窗外的结构化日期） */
	| { code: "time-dropped"; engine: string; count: number }
	/** 有若干条日期是上游估计值，未用于过滤 */
	| { code: "time-estimated"; engine: string; count: number }
	/** 该引擎因健康度闸门被跳过 */
	| { code: "benched"; engine: string; reason: string; retryIn: string }
	/** 该引擎无法服务本次请求（例如 query 超过它的长度上限） */
	| { code: "skipped"; engine: string; reason: string }
	/** 抓取时被丢弃的不可用 URL */
	| { code: "fetch-dropped-urls"; count: number; sample: string }
	/** 查询层面的冲突（例如字段与操作符给出了不同的时间窗） */
	| { code: "query-conflict"; detail: string };

/**
 * 渲染成面向模型的一句话。
 *
 * 统一格式：`<引擎>: <事实>`。引擎前缀让多引擎输出里能看出是谁降级了；
 * 唯一的例外是 `benched`（原因里已含引擎语义，前缀仍然保留以保持一致）。
 */
export function renderNote(note: DegradeNote): string {
	switch (note.code) {
		case "limit-clamped":
			return `${note.engine}: limit clamped to ${note.value} (cap ${note.cap})`;
		case "include-truncated":
			return `${note.engine}: include_domains truncated to ${note.kept} (cap ${note.cap})`;
		case "include-multi-site":
			return `${note.engine}: include_domains has ${note.sites} sites but only ${note.cap} is pushed down; results are filtered locally`;
		case "include-path-dropped":
			return `${note.engine}: ${note.count} include_domains entr(ies) included a path, which is not supported; the whole site is searched instead`;
		case "exclude-path-dropped":
			return `${note.engine}: ${note.count} exclude_domains entr(ies) included a path; only domains are supported, so the path was ignored`;
		case "date-unparsed":
			return `${note.engine}: ${note.field} could not be parsed; ignored`;
		case "field-dropped":
			return `${note.engine}: ${note.field} is not supported and was dropped`;
		case "engine-warning":
			return `${note.engine}: ${note.message}`;
		case "domain-filtered":
			return `${note.engine}: local domain filter ${note.before} results -> ${note.after}`;
		case "time-dropped":
			return `${note.engine}: dropped ${note.count} result(s) dated outside the requested window`;
		case "time-estimated":
			return `${note.engine}: ${note.count} result(s) have an estimated date and were not filtered`;
		case "benched":
			return `${note.engine}: skipped (${note.reason}, retry in ${note.retryIn})`;
		case "skipped":
			return `${note.engine}: skipped for this request (${note.reason})`;
		case "query-conflict":
			return `query: ${note.detail}`;
		case "fetch-dropped-urls":
			return `${note.count} URL(s) were not usable and were skipped: ${note.sample}`;
	}
}
