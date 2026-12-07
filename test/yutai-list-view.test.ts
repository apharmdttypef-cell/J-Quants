// 優待クロス一覧のスマホ表示(カード)の純関数をルートのjestで検証する。
import {
  CARD_SORT_OPTIONS,
  DEFAULT_SORT_ID,
  sortingForColumn,
  sortSelection,
  summarizeListFilters,
  toggleSortDirection,
  type ListFilterSummaryInput,
} from '../frontend/src/lib/yutai-list-view';

describe('card sort selection', () => {
  test('shows the default order when the table is not sorted', () => {
    expect(sortSelection([])).toEqual({ id: DEFAULT_SORT_ID, desc: false });
  });

  test('follows the column the table is sorted by', () => {
    expect(sortSelection([{ id: 'forecastP90', desc: true }])).toEqual({ id: 'forecastP90', desc: true });
  });

  test('falls back to the default for a column the cards do not offer', () => {
    expect(sortSelection([{ id: 'company', desc: false }])).toEqual({ id: DEFAULT_SORT_ID, desc: false });
  });

  test('choosing a column starts in that column first direction, and the default clears sorting', () => {
    expect(sortingForColumn('value', true)).toEqual([{ id: 'value', desc: true }]);
    expect(sortingForColumn('rightsDate', false)).toEqual([{ id: 'rightsDate', desc: false }]);
    expect(sortingForColumn(DEFAULT_SORT_ID, true)).toEqual([]);
  });

  test('toggles the direction, and does nothing for the default order', () => {
    expect(toggleSortDirection([{ id: 'value', desc: true }])).toEqual([{ id: 'value', desc: false }]);
    expect(toggleSortDirection([])).toEqual([]);
  });

  test('offers every sortable column of the list once', () => {
    const ids = CARD_SORT_OPTIONS.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining(['rightsDate', 'judgment', 'forecastP90', 'tseForecastP50', 'requiredInvestment', 'lastGyakuhibu']),
    );
  });
});

describe('summarizeListFilters', () => {
  const ALL = ['danger', 'caution', 'safe', 'general-only', 'na'];
  const LABELS = { danger: '危険', caution: '注意', safe: '安全', 'general-only': '制度信用不可', na: '対象外' };
  const base: ListFilterSummaryInput = {
    rightsDateFrom: '2026-12-01',
    rightsDateTo: '2026-12-31',
    keyword: '',
    selectedStatuses: new Set(['caution', 'safe', 'general-only', 'na']),
    allStatuses: ALL,
    statusLabels: LABELS,
    priceMin: '',
    priceMax: '',
    investmentMin: '',
    investmentMax: '',
    crossEligible: 'all',
  };

  test('summarizes the default conditions', () => {
    expect(summarizeListFilters(base)).toBe('12/01〜12/31・危険を除く');
  });

  test('omits the judgement when every status is selected', () => {
    expect(summarizeListFilters({ ...base, selectedStatuses: new Set(ALL) })).toBe('12/01〜12/31');
  });

  test('lists the kept statuses when most are excluded', () => {
    expect(summarizeListFilters({ ...base, selectedStatuses: new Set(['safe']) })).toBe('12/01〜12/31・判定: 安全');
    expect(summarizeListFilters({ ...base, selectedStatuses: new Set() })).toBe('12/01〜12/31・判定なし');
  });

  test('mentions the keyword and the other conditions that are set', () => {
    expect(
      summarizeListFilters({ ...base, keyword: ' QUO ', investmentMax: '300000', crossEligible: 'ok' }),
    ).toBe('12/01〜12/31・危険を除く・キーワード「QUO」・必要資金・長期保有');
  });

  test('says there are no conditions when nothing is set', () => {
    expect(
      summarizeListFilters({ ...base, rightsDateFrom: '', rightsDateTo: '', selectedStatuses: new Set(ALL) }),
    ).toBe('条件なし');
  });
});
