// 優待クロス一覧のスマホ表示(カード)で使う純関数。ルートのjestで検証する。
// 設計: docs/superpowers/specs/2026-12-07-responsive-design.md
//
// このファイルは相対importを持たない(ルートのtsc(NodeNext)が拡張子なしの相対importを
// エラーにするため。yutai-budget.tsと同じ理由)。

// スマホ表示に切り替える幅。CSSの@media (max-width: 640px)と同じ値にする。
export const MOBILE_QUERY = '(max-width: 640px)';

// TanStack TableのSortingStateと同じ形(依存を持たないよう構造だけ合わせる)
export type SortingEntry = { id: string; desc: boolean };

export const DEFAULT_SORT_ID = 'default';

// カード表示の「並び順」の選択肢。idは一覧の列id(表の見出しクリックと同じ並び替えになる)。
export const CARD_SORT_OPTIONS: readonly { id: string; label: string }[] = [
  { id: DEFAULT_SORT_ID, label: '既定(判定順)' },
  { id: 'rightsDate', label: '権利日' },
  { id: 'judgment', label: '判定' },
  { id: 'forecastP90', label: '想定逆日歩(最悪)' },
  { id: 'forecastP50', label: '想定逆日歩' },
  { id: 'tseForecastP50', label: '想定逆日歩(現在需給)' },
  { id: 'pOccur', label: '発生確率' },
  { id: 'lendingGrowth4w', label: '貸株残(4週前比)' },
  { id: 'maxGyakuhibu', label: '最大逆日歩' },
  { id: 'closePrice', label: '前日株価' },
  { id: 'value', label: '優待価値' },
  { id: 'requiredShares', label: '必要株数' },
  { id: 'crossEligible', label: '長期保有' },
  { id: 'requiredInvestment', label: '必要資金' },
  { id: 'lastGyakuhibu', label: '前回逆日歩' },
];

// 表の並び替え状態から、カードのセレクトに出す値を求める。未選択・選択肢に無い列は既定。
export function sortSelection(sorting: readonly SortingEntry[]): { id: string; desc: boolean } {
  const first = sorting[0];
  if (!first || !CARD_SORT_OPTIONS.some((o) => o.id === first.id)) return { id: DEFAULT_SORT_ID, desc: false };
  return { id: first.id, desc: first.desc };
}

// セレクトで列を選んだときの並び替え状態。firstDescは列ごとの最初の向き(表の見出しを
// 初めて押したときと同じ向き。金額の大きい方を先に見たい列は降順から)。
export function sortingForColumn(id: string, firstDesc: boolean): SortingEntry[] {
  return id === DEFAULT_SORT_ID ? [] : [{ id, desc: firstDesc }];
}

// 昇順・降順の切り替え。既定の並び順には向きが無いので何もしない。
export function toggleSortDirection(sorting: readonly SortingEntry[]): SortingEntry[] {
  const { id, desc } = sortSelection(sorting);
  return id === DEFAULT_SORT_ID ? [] : [{ id, desc: !desc }];
}

export interface ListFilterSummaryInput {
  rightsDateFrom: string;
  rightsDateTo: string;
  keyword: string;
  // 選んでいる判定と、全判定の並び(表示順)・表示名
  selectedStatuses: ReadonlySet<string>;
  allStatuses: readonly string[];
  statusLabels: Readonly<Record<string, string>>;
  priceMin: string;
  priceMax: string;
  investmentMin: string;
  investmentMax: string;
  crossEligible: string;
}

// "2026-12-01" → "12/01"
function shortDate(date: string): string {
  return date.length >= 10 ? `${date.slice(5, 7)}/${date.slice(8, 10)}` : date;
}

// 折りたたんだ絞り込み欄の見出しに出す、今の条件の短い要約。
// 例: 「12/01〜12/31・危険を除く・キーワード「QUO」・必要資金」
export function summarizeListFilters(input: ListFilterSummaryInput): string {
  const parts: string[] = [];
  if (input.rightsDateFrom || input.rightsDateTo) {
    parts.push(`${input.rightsDateFrom ? shortDate(input.rightsDateFrom) : ''}〜${input.rightsDateTo ? shortDate(input.rightsDateTo) : ''}`);
  }
  const excluded = input.allStatuses.filter((s) => !input.selectedStatuses.has(s));
  if (excluded.length === input.allStatuses.length) {
    parts.push('判定なし');
  } else if (excluded.length > 0) {
    const label = (s: string) => input.statusLabels[s] ?? s;
    // 外したものが少ないなら「〜を除く」、多いなら残したものを並べる
    parts.push(
      excluded.length <= input.allStatuses.length / 2
        ? `${excluded.map(label).join('・')}を除く`
        : `判定: ${input.allStatuses.filter((s) => input.selectedStatuses.has(s)).map(label).join('・')}`,
    );
  }
  if (input.keyword.trim() !== '') parts.push(`キーワード「${input.keyword.trim()}」`);
  if (input.priceMin.trim() !== '' || input.priceMax.trim() !== '') parts.push('株価');
  if (input.investmentMin.trim() !== '' || input.investmentMax.trim() !== '') parts.push('必要資金');
  if (input.crossEligible !== 'all') parts.push('長期保有');
  return parts.length > 0 ? parts.join('・') : '条件なし';
}
