import { useCallback, useSyncExternalStore } from 'react';

// CSSのメディアクエリが今当てはまるか。画面幅やタッチ端末かどうかで、描画する部品そのものを
// 切り替えるときに使う(CSSで隠すだけだと、数百行の一覧でDOMが倍になるため)。
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
}
