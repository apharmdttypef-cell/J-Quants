import type { ReactNode } from 'react';
import * as HoverCard from '@radix-ui/react-hover-card';
import * as Popover from '@radix-ui/react-popover';
import { useMediaQuery } from '../lib/useMediaQuery';

// 用語の説明や内訳を出す小さな吹き出し。
// - マウスのある端末: 今までどおりホバーで開く(HoverCard)。見た目・DOMは置き換え前と同じ。
// - タッチ端末: ホバーが無いので、タップで開閉する(Popover)。外側のタップやEscで閉じる。
// 設計: docs/superpowers/specs/2026-12-07-responsive-design.md
export function InfoTip({ label, children }: { label: ReactNode; children: ReactNode }) {
  const canHover = useMediaQuery('(hover: hover)');

  if (canHover) {
    return (
      <HoverCard.Root openDelay={0}>
        <HoverCard.Trigger asChild>
          <span tabIndex={0} className="gyakuhibu-hover">
            {label}
          </span>
        </HoverCard.Trigger>
        <HoverCard.Portal>
          <HoverCard.Content className="gyakuhibu-tooltip" side="bottom" sideOffset={8}>
            {children}
          </HoverCard.Content>
        </HoverCard.Portal>
      </HoverCard.Root>
    );
  }

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="gyakuhibu-hover info-tip__button"
          // 表の見出し(並び替え)や行(詳細ページへ移動)のクリックまで届かないようにする
          onClick={(e) => e.stopPropagation()}
        >
          {label}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="gyakuhibu-tooltip"
          side="bottom"
          sideOffset={8}
          collisionPadding={16}
          // Portalの中のクリックもReactの木では行・見出しへ伝わるので、ここでも止める
          onClick={(e) => e.stopPropagation()}
        >
          {children}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
