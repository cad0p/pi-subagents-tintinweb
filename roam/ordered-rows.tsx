// Rows a person puts in order, inside a RowList: each has a handle that is dragged with a finger or the mouse, or moved
// with the arrow keys. It holds no order of its own: a drop or a key says which row goes where.
import { MenuIcon } from "@earendil-works/pi-roam/v1/web";
import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useRef, useState } from "react";
import styles from "./ordered-rows.module.css";

export type OrderedRow = {
  /** What a screen reader calls it. */
  readonly name: string;
  /** Rows of Pi Roam's own, for the place it has now, also while it is dragged; the first is the one the handle stands beside. */
  readonly rows: (place: number) => ReactNode;
};

type OrderedRowsProps = {
  readonly rows: readonly OrderedRow[];
  readonly onMove: (from: number, to: number) => void;
  readonly words: {
    readonly move: (name: string) => string;
    readonly how: string;
    readonly moved: (name: string, place: number, of: number) => string;
  };
};

/** A row that is being dragged: where each row was, and how far the pointer took this one. */
type Drag = {
  readonly from: number;
  readonly to: number;
  readonly by: number;
  readonly heights: readonly number[];
};

/** How near the edge of what scrolls a drag scrolls it, and how far in one frame. */
const EDGE = 48;
const STEP = 8;

/** The place row `from` has once its middle went `by` down. */
export function landsAt(from: number, by: number, heights: readonly number[]): number {
  let to = from;
  let passed = 0;
  // A neighbour gives way once half of it is covered.
  if (by > 0) while (to + 1 < heights.length && by > passed + heights[to + 1]! / 2) passed += heights[++to]!;
  else while (to > 0 && -by > passed + heights[to - 1]! / 2) passed += heights[--to]!;
  return to;
}

function scrollerOf(at: HTMLElement): HTMLElement {
  for (let each = at.parentElement; each !== null; each = each.parentElement)
    if (each.scrollHeight > each.clientHeight && /auto|scroll/.test(getComputedStyle(each).overflowY)) return each;
  return document.documentElement;
}

export function OrderedRows({ rows, onMove, words }: OrderedRowsProps) {
  const items = useRef<(HTMLLIElement | null)[]>([]);
  const [drag, setDrag] = useState<Drag>();
  const [said, setSaid] = useState("");
  // The row a key moved is another element by then: the focus goes along with it.
  const follow = useRef<number>(undefined);
  useEffect(() => {
    if (follow.current === undefined) return;
    items.current[follow.current]?.querySelector<HTMLElement>("[data-row-handle]")?.focus();
    follow.current = undefined;
  });
  const stop = useRef<() => void>(undefined);
  useEffect(() => () => stop.current?.(), []);

  const move = (from: number, to: number) => {
    if (to === from || to < 0 || to >= rows.length) return;
    follow.current = to;
    setSaid(words.moved(rows[from]!.name, to + 1, rows.length));
    onMove(from, to);
  };
  const latest = useRef(move);
  latest.current = move;

  const start = (from: number, event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !event.isPrimary || drag !== undefined) return;
    // No text is marked, and no press of the row under it.
    event.preventDefault();
    const handle: HTMLButtonElement = event.currentTarget;
    handle.focus({ preventScroll: true });
    const { pointerId } = event;
    const scroller = scrollerOf(handle);
    const heights = rows.map((_row, at) => items.current[at]?.getBoundingClientRect().height ?? 0);
    const least = -heights.slice(0, from).reduce((sum, each) => sum + each, 0);
    const most = heights.slice(from + 1).reduce((sum, each) => sum + each, 0);
    const began = { y: event.clientY, scrolled: scroller.scrollTop };
    let y = event.clientY;
    let now: Drag = { from, to: from, by: 0, heights };
    const draw = () => {
      const by = Math.min(most, Math.max(least, y - began.y + scroller.scrollTop - began.scrolled));
      if (by === now.by) return;
      now = { ...now, by, to: landsAt(from, by, heights) };
      setDrag(now);
    };
    let frame = 0;
    const scroll = () => {
      const box = scroller === document.documentElement ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
      const way = y < box.top + EDGE && now.by > least ? -STEP : y > box.bottom - EDGE && now.by < most ? STEP : 0;
      if (way !== 0) {
        scroller.scrollTop += way;
        draw();
      }
      frame = requestAnimationFrame(scroll);
    };
    const on = new AbortController();
    const end = (drops: boolean) => {
      on.abort();
      cancelAnimationFrame(frame);
      stop.current = undefined;
      setDrag(undefined);
      if (drops) latest.current(from, now.to);
    };
    stop.current = () => end(false);
    const { signal } = on;
    handle.setPointerCapture(pointerId);
    handle.addEventListener(
      "pointermove",
      (moved) => {
        if (moved.pointerId !== pointerId) return;
        y = moved.clientY;
        draw();
      },
      { signal },
    );
    handle.addEventListener("pointerup", () => end(true), { signal });
    handle.addEventListener("pointercancel", () => end(false), { signal });
    // Before the sheet hears it, which Escape would close.
    window.addEventListener(
      "keydown",
      (key) => {
        if (key.key !== "Escape") return;
        key.preventDefault();
        key.stopPropagation();
        end(false);
      },
      { signal, capture: true },
    );
    setDrag(now);
    frame = requestAnimationFrame(scroll);
  };
  const onKey = (at: number, event: KeyboardEvent) => {
    const to = event.key === "ArrowUp" ? at - 1 : event.key === "ArrowDown" ? at + 1 : undefined;
    if (to === undefined || drag !== undefined) return;
    event.preventDefault();
    move(at, to);
  };
  /** How far a row stands from its place: the dragged one with the pointer, those it passed out of its way. */
  const shift = (at: number) => {
    if (drag === undefined) return 0;
    const { from, to, by, heights } = drag;
    if (at === from) return by;
    if (at > from && at <= to) return -heights[from]!;
    return at < from && at >= to ? heights[from]! : 0;
  };
  const placeOf = (at: number) => (at === drag?.from ? drag.to : at + Math.sign(shift(at)));
  return (
    <>
      {rows.map(({ name, rows: inside }, at) => (
        <li
          className={styles.item}
          data-dragged={drag?.from === at ? "" : undefined}
          data-row-ordered={at}
          data-shifts={drag === undefined ? undefined : ""}
          // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place in the order.
          key={at}
          ref={(item) => {
            items.current[at] = item;
          }}
          style={drag === undefined ? undefined : { transform: `translateY(${shift(at)}px)` }}
        >
          {rows.length < 2 ? null : (
            <button
              aria-label={words.move(name)}
              className={styles.handle}
              // The sheet of a phone is closed by a finger that goes down on it.
              data-base-ui-swipe-ignore=""
              data-row-handle=""
              onKeyDown={(event) => onKey(at, event)}
              onPointerDown={(event) => start(at, event)}
              title={words.how}
              type="button"
            >
              <MenuIcon />
            </button>
          )}
          <ul className={styles.rows}>{inside(placeOf(at))}</ul>
        </li>
      ))}
      <li aria-live="polite" className={styles.said}>
        {said}
      </li>
    </>
  );
}
